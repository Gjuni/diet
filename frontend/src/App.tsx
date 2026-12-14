import { lazy, Suspense, useEffect } from 'react';
import { BrowserRouter, Navigate, Route, Routes, useLocation } from 'react-router-dom';
import { AuthProvider, useAuth } from './auth/AuthContext';
import { ApprovalPage, ChangePasswordPage, ForcedPasswordChangePage, ForgotPasswordPage, LoginPage, SignupPage } from './auth/AuthPages';
import { GuestOnly, RequireApp, RequireAuthNoProfile, RequireMoney } from './auth/guards';
import { ProfileSetupPage } from './auth/ProfileSetupPage';
import { ToastProvider } from './design';
import { ThemeProvider, useThemeColor } from './design/theme';
import { HomePage } from './home/HomePage';
import { AppShell, spaceOf } from './layout/AppShell';
import { BrandLoading } from './layout/BrandLoading';
import { SettingsPage } from './settings/SettingsPage';
import { FitCalendarPage } from './spaces/fit/FitCalendarPage';
import { FitDayPage } from './spaces/fit/FitDayPage';
import { FitLayout } from './spaces/fit/FitLayout';
import { MealNewPage } from './spaces/fit/MealNewPage';
import { WorkoutPage } from './spaces/fit/WorkoutPage';
import { MoneyCalendarPage } from './spaces/money/MoneyCalendarPage';
import { MoneyLayout } from './spaces/money/MoneyLayout';
import { MoneyRecordsPage } from './spaces/money/MoneyRecordsPage';
import { MoneySettingsPage } from './spaces/money/MoneySettingsPage';
import { hideSplash } from './splash';
import { ServerTimeProvider } from './time/ServerTime';

// 통계 화면(차트)은 들어갈 때 따로 받는다.
const MoneyStatsPage = lazy(() => import('./spaces/money/MoneyStatsPage').then((m) => ({ default: m.MoneyStatsPage })));
const FitStatsPage = lazy(() => import('./spaces/fit/FitStatsPage').then((m) => ({ default: m.FitStatsPage })));
// 관리자 화면은 관리자만 쓴다 → 따로 받는다.
const AdminPage = lazy(() => import('./admin/AdminPage').then((m) => ({ default: m.AdminPage })));
const AdminLoginPage = lazy(() => import('./admin/AdminPage').then((m) => ({ default: m.AdminLoginPage })));

/** 현재 공간을 뿌리에 표시한다 → --color-accent 가 공간 색으로 바뀌고, 시트(포털)도 같은 색을 따른다. */
function AppRoot() {
  const { pathname } = useLocation();
  const space = spaceOf(pathname);
  useThemeColor(space);
  // 로그인 여부를 알아내 첫 화면을 그릴 수 있게 되면 시작 화면을 걷는다
  const { status } = useAuth();
  useEffect(() => {
    if (status !== 'loading') hideSplash();
  }, [status]);
  return (
    <div id="app-root" data-space={space === 'none' ? undefined : space}>
      <Routes>
        <Route path="/login" element={<GuestOnly><LoginPage /></GuestOnly>} />
        <Route path="/signup" element={<GuestOnly><SignupPage /></GuestOnly>} />
        <Route path="/approval" element={<GuestOnly><ApprovalPage /></GuestOnly>} />
        {/* 관리자: 일반 로그인(/login)과 주소가 다르다. 일반 계정의 로그인 여부와 상관없이 열린다 */}
        <Route path="/adminLogin" element={<Suspense fallback={<BrandLoading />}><AdminLoginPage /></Suspense>} />
        <Route path="/admin" element={<Suspense fallback={<BrandLoading />}><AdminPage /></Suspense>} />
        <Route path="/password/forgot" element={<GuestOnly><ForgotPasswordPage /></GuestOnly>} />
        <Route path="/password/reset" element={<ForcedPasswordChangePage />} />
        <Route path="/setup" element={<RequireAuthNoProfile><ProfileSetupPage /></RequireAuthNoProfile>} />

        <Route element={<RequireApp><AppShell /></RequireApp>}>
          <Route index element={<HomePage />} />
          <Route path="settings" element={<SettingsPage />} />
          <Route path="password/change" element={<ChangePasswordPage />} />

          <Route path="money" element={<RequireMoney><MoneyLayout /></RequireMoney>}>
            <Route index element={<Navigate to="/money/calendar" replace />} />
            <Route path="calendar" element={<MoneyCalendarPage />} />
            <Route path="records" element={<MoneyRecordsPage />} />
            <Route path="stats" element={<Suspense fallback={<BrandLoading />}><MoneyStatsPage /></Suspense>} />
            <Route path="settings" element={<MoneySettingsPage />} />
          </Route>

          <Route path="fit" element={<FitLayout />}>
            {/* 핏에 들어오면 달력이 먼저 나온다 */}
            <Route index element={<Navigate to="/fit/calendar" replace />} />
            <Route path="calendar" element={<FitCalendarPage />} />
            <Route path="day/:date" element={<FitDayPage />} />
            <Route path="meal/new" element={<MealNewPage />} />
            <Route path="workout" element={<WorkoutPage />} />
            <Route path="stats" element={<Suspense fallback={<BrandLoading />}><FitStatsPage /></Suspense>} />
          </Route>
        </Route>
        <Route path="*" element={<Navigate to="/" replace />} />
      </Routes>
    </div>
  );
}

export function App() {
  return (
    <BrowserRouter>
      <ThemeProvider>
        <ServerTimeProvider>
          <AuthProvider>
            <ToastProvider>
              <AppRoot />
            </ToastProvider>
          </AuthProvider>
        </ServerTimeProvider>
      </ThemeProvider>
    </BrowserRouter>
  );
}
