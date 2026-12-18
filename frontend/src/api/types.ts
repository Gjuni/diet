export type Sex = 'male' | 'female';
export type ActivityLevel = 'sedentary' | 'light' | 'moderate' | 'active' | 'very_active';
export type GoalType = 'lose' | 'maintain' | 'gain';
export type MealSlot = 'breakfast' | 'lunch' | 'dinner' | 'snack';
export type Confidence = 'high' | 'medium' | 'low';
export type Category =
  | '한식'
  | '중식'
  | '일식'
  | '양식'
  | '분식'
  | '아시안'
  | '패스트푸드'
  | '샐러드/건강식'
  | '디저트/간식'
  | '음료'
  | '기타';

export interface MacroRatio {
  carbs: number;
  protein: number;
  fat: number;
}
export interface Per100g {
  carbs: number;
  protein: number;
  fat: number;
  /** 100g당 열량을 따로 아는 경우(영양성분표의 표기 열량, 술). 없으면 탄×4 + 단×4 + 지×9 로 계산한다 */
  kcal?: number | null;
}

export interface User {
  id: string;
  email: string;
  nickname: string;
  created_at: string;
}

export interface Profile {
  sex: Sex;
  birth_date: string;
  height_cm: number;
  start_weight_kg: number;
  goal_weight_kg: number;
  activity_level: ActivityLevel;
  goal_type: GoalType;
  /** 하루 목표 칼로리 (사용자가 정한 값) */
  target_kcal: number;
  /** 매주 월요일 하루 목표에서 줄일 폭. 0 이면 줄이지 않는다. 실제로 줄일지는 코치가 이 폭 안에서 정한다 */
  weekly_reduction_kcal: number;
  /** 사용자가 직접 입력한 기초대사량 / 활동대사량 (없으면 공식으로 계산) */
  bmr_kcal_input: number | null;
  tdee_kcal_input: number | null;
  macro_ratio: MacroRatio;
  target_macros_g: { carbs_g: number; protein_g: number; fat_g: number };
}

export interface Metrics {
  age: number;
  current_weight_kg: number;
  bmi: number;
  /** 실제로 쓰는 값: 직접 입력했으면 그 값, 아니면 공식 */
  bmr: number;
  tdee: number;
  bmr_source: 'input' | 'formula';
  tdee_source: 'input' | 'formula';
  /** 공식으로 계산한 값 (입력 칸의 참고값) */
  bmr_formula: number;
  tdee_formula: number;
  min_target_kcal: number;
}

/** 목표 칼로리 화면 아래에 보여 주는 코치의 추천 */
export interface TargetAdvice {
  recommended_kcal: number;
  recommended_weekly_reduction_kcal: number;
  /** 사용자가 적은 값에 대한 평가 */
  level: 'ok' | 'caution' | 'danger';
  message: string;
  /** ai = 코치가 쓴 추천, rule = 코치를 부를 수 없어 공식으로 계산한 추천 */
  source: 'ai' | 'rule';
}

/** 코치가 끼니에 남긴 한마디. status 가 pending 이면 만드는 중 */
export interface MealCoach {
  status: 'pending' | 'done' | 'failed';
  level: 'ok' | 'adjust' | null;
  note: string | null;
  flags: string[];
}

export interface Settings {
  /** 가계부(짠) 공간 사용 여부 */
  money_enabled: boolean;
}

export interface MeResponse {
  user: User;
  settings: Settings;
  profile: Profile | null;
  metrics: Metrics | null;
  today: string;
}

export interface SessionResponse {
  access_token: string;
  user: User;
}

export interface LoginResponse extends Partial<SessionResponse> {
  password_change_required?: boolean;
  password_change_token?: string;
  /** 로그인은 됐지만 비밀번호가 지금의 기준에 맞지 않는다 */
  password_change_recommended?: boolean;
}

/** 가입 응답: 바로 로그인되거나(access_token), 승인 대기로 만들어진다(approval_required) */
export interface SignupResponse extends Partial<SessionResponse> {
  approval_required?: boolean;
}

export interface ServerTime {
  timezone: string;
  now_utc: string;
  now_ms: number;
  kst_date: string;
  kst_time: string;
  week_start: string;
  month: string;
}

export interface CalendarDay {
  date: string;
  kcal: number | null;
  meal_count: number;
  items_missing_grams: number;
  exercised: boolean;
  weight_kg: number | null;
  has_record: boolean;
}

export interface CalendarResponse {
  month: string;
  today: string;
  exercise_count: number;
  target_kcal: number | null;
  days: CalendarDay[];
}

export interface MealItem {
  id: string;
  meal_id: string;
  name: string;
  category: Category;
  grams: number | null;
  grams_source: 'ai' | 'user' | null;
  grams_confidence: Confidence | null;
  needs_grams: boolean;
  per_100g: Per100g;
  /** 먹은 양의 단위. serving = 제공량 × 개수 (g 이 적혀 있지 않은 영양성분으로 기록한 음식) */
  amount_unit: 'g' | 'serving';
  servings: number | null;
  serving_name: string | null;
  per_serving: PerServing | null;
  carbs_g: number | null;
  protein_g: number | null;
  fat_g: number | null;
  kcal: number | null;
  note: string | null;
}

export interface Meal {
  id: string;
  eaten_at: string;
  eaten_at_kst: string;
  time_kst: string;
  local_date: string;
  meal_slot: MealSlot;
  source: 'ai' | 'manual';
  coach: MealCoach | null;
  items: MealItem[];
  /** 이 끼니에 든 음식들의 합계 (먹은 양을 적지 않은 음식은 빠진다). 서버가 계산한다 */
  totals: MealTotals;
}

export interface MealTotals {
  carbs_g: number;
  protein_g: number;
  fat_g: number;
  kcal: number;
}

export interface DayTotals {
  meal_count: number;
  item_count: number;
  items_missing_grams: number;
  carbs_g: number;
  protein_g: number;
  fat_g: number;
  kcal: number;
}

export interface DayResponse {
  date: string;
  today: string;
  is_today: boolean;
  daily_log: { exercised: boolean; weight_kg: number | null };
  meals: Meal[];
  totals: DayTotals;
  targets: { kcal: number; macro_ratio: MacroRatio; carbs_g: number; protein_g: number; fat_g: number } | null;
}

/** 영양성분표에서 고를 수 있는 분량 하나 (1봉지 / 총 내용량) */
/** 제공량 1개의 값 (g 이 적혀 있지 않은 영양성분: "1회 제공량", "1개"). kcal 이 없으면 탄·단·지로 계산한다 */
export interface PerServing {
  carbs: number;
  protein: number;
  fat: number;
  kcal?: number | null;
}

export interface LabelOption {
  kind: 'serving' | 'total' | 'hundred';
  /** "1봉지", "1회 제공량", "총 내용량", "100g", "1인분" */
  name: string;
  /** 이 분량의 g. 표에 g 이 없으면 null → 제공량 × 개수로 기록한다 */
  grams: number | null;
  /** 이 분량 1개에 든 값 (표에 적힌 숫자) */
  per: PerServing;
  /** g 을 아는 분량: g 으로 저장할 때 쓰는 100g당 값 */
  per_100g: Per100g | null;
}

export interface LabelView {
  options: LabelOption[];
  /** 표에 열량만 있어서 탄·단·지는 추정값이다 */
  macros_estimated: boolean;
}

export interface AnalyzedItem {
  name: string;
  category: Category;
  amount_unit: 'g' | 'serving';
  estimated_grams: number | null;
  grams_confidence: Confidence;
  per_100g: Per100g;
  /** 제공량 단위일 때: 제공량의 이름("1회 제공량", "1조각"), 먹은 개수(기본 1), 제공량 1개의 값. grams = 사진에서 본 1개의 무게 */
  serving: { name: string; count: number; per: PerServing; grams?: number } | null;
  macros_estimated: boolean;
  note: string | null;
  /** 영양성분의 숫자를 읽은 항목 (false 면 음식 사진을 보고 추정한 값) */
  from_label: boolean;
  /** 영양성분에서 읽은, 고를 수 있는 분량들 (아니면 null) */
  label: LabelView | null;
  /** 업체가 낸 값(식약처 자료의 그 업체 메뉴·제품)을 쓴 항목이면 그 업체와 메뉴 */
  official?: { brand: string; menu: string } | null;
  /** 전에 기록한 값을 그대로 쓴 항목 (이름으로 찾기) */
  mine?: boolean;
  nutrition: { carbs_g: number; protein_g: number; fat_g: number; kcal: number } | null;
}

export type JobStatus = 'queued' | 'processing' | 'needs_closeup' | 'succeeded' | 'failed' | 'canceled' | 'expired';

export interface AnalysisJob {
  id: string;
  status: JobStatus;
  queue_position: number | null;
  result: { is_food: boolean; items: AnalyzedItem[]; model: string } | null;
  /** 먼저 나온 결과가 있다: 더 정확한 모델을 기다리지 않고 바로 볼 수 있다 */
  skippable?: boolean;
  /** needs_closeup 일 때: 몇 번째 사진(0 부터)의 어느 영역([왼쪽, 위, 오른쪽, 아래], 0~1)을 잘라 올릴지 */
  closeup: { image: number; bbox: [number, number, number, number] } | null;
  error: { code: string; message: string; manual_entry_suggested: true } | null;
}

export interface WeightStats {
  range: string;
  from: string;
  to: string;
  points: Array<{ date: string; weight_kg: number; ma7: number }>;
  start_weight_kg: number | null;
  goal_weight_kg: number | null;
  latest_weight_kg: number | null;
  change_from_start_kg: number | null;
  trend_kg_per_week: number | null;
  trend_sample_size: number;
}

export interface WeeklyCalories {
  week_start: string;
  week_end: string;
  today: string;
  target_kcal: number | null;
  days: Array<{ date: string; weekday: string; kcal: number; has_record: boolean; items_missing_grams: number; is_future: boolean }>;
  total_kcal: number;
  recorded_days: number;
  avg_kcal: number;
}

export interface MacroRatioStats {
  range: string;
  from: string;
  to: string;
  recorded_days: number;
  items_missing_grams: number;
  totals: { carbs_g: number; protein_g: number; fat_g: number; kcal: number };
  actual_ratio: MacroRatio | null;
  target_ratio: MacroRatio | null;
}

export interface Adjustment {
  id: string;
  week_start: string;
  prev_target_kcal: number;
  adjustment_kcal: number;
  new_target_kcal: number;
  ai_adjustment_kcal: number | null;
  macro_ratio: MacroRatio;
  reason: string;
  confidence: Confidence | null;
  status: 'applied' | 'rejected' | 'failed';
  created_at: string;
  can_reject: boolean;
}

// -----------------------------------------------------------------------------
// 가계부 (짠)
// -----------------------------------------------------------------------------
export type MoneyKind = 'income' | 'expense';

export interface MoneyCategory {
  id: number;
  kind: MoneyKind;
  name: string;
  color: string | null;
  sort_order: number;
  /** "고정 지출" 카테고리 (지울 수 없다) */
  is_fixed: boolean;
}

/** 고정 지출 항목: 매달 day 일에 amount 원 */
/** 고정 지출: 지출명 · 금액 · 매달 며칠 */
export interface FixedExpense {
  id: number;
  name: string;
  amount: number;
  day: number;
}

export interface MoneyRecord {
  id: number;
  kind: MoneyKind;
  /** 원 단위 정수 */
  amount: number;
  memo: string | null;
  occurred_at: string;
  time_kst: string;
  local_date: string;
  /** 이 기록을 만든 고정 지출 (직접 적은 기록은 null) */
  fixed_id: number | null;
  category: { id: number; name: string; color: string | null; deleted: boolean };
}

/** 사진에서 읽은 한 줄 (저장하기 전의 초안) */
export interface ScanRow {
  type: MoneyKind | 'fixed';
  amount: number | null;
  /** 금액이 확인됐다. false 면 사용자가 확인해야 저장된다 */
  sure: boolean;
  other: number | null;
  title: string | null;
  memo: string | null;
  date: string | null;
  time: string | null;
  day: number | null;
  date_unsure: boolean;
  category_id: number | null;
  skip: 'canceled' | 'duplicate' | null;
  /** 금액 글자의 자리 [왼쪽, 위, 오른쪽, 아래] 0~1 */
  box: [number, number, number, number] | null;
}

export interface MoneyScan {
  id: string;
  /** checking: 먼저 읽은 결과를 미리 보여 주는 중 (금액을 확인하고 있다) */
  status: 'reading' | 'checking' | 'done' | 'failed';
  kind: 'receipt' | 'statement' | 'fixed_memo' | 'none' | null;
  rows: ScanRow[];
  /** 글자가 흐린 사진: 검산으로 확인되지 않은 금액은 모두 사용자가 확인한다 */
  blurry: boolean;
  error: { code: string; message: string } | null;
}

export interface MoneyTotals {
  income: number;
  expense: number;
  balance: number;
}

export interface MoneyRecordsResponse {
  month: string | null;
  q: string | null;
  today: string;
  records: MoneyRecord[];
  totals: MoneyTotals;
  count: number;
  truncated: boolean;
}

export interface MoneyCalendarResponse {
  month: string;
  today: string;
  days: Array<{ date: string; income: number; expense: number; count: number }>;
  totals: MoneyTotals;
  prev: MoneyTotals & { month: string };
  /** 이번 달을 볼 때만: 전월 1일 ~ 같은 일자까지의 합계 */
  prev_same_period: (MoneyTotals & { through: string }) | null;
  /** 이 달에 고정 지출이 있는 날 (달력에 점으로 찍는다). 아직 오지 않은 날의 금액은 합계에 없다 */
  fixed: Array<{ date: string; name: string }>;
}

export type StatRange = '1w' | '1m' | '3m' | '1y';

export interface CategoryShare {
  category_id: number;
  name: string;
  color: string | null;
  deleted: boolean;
  amount: number;
  count: number;
  share_pct: number;
}

export interface MoneyStatsResponse {
  range: StatRange;
  from: string;
  to: string;
  bucket: 'day' | 'week' | 'month';
  totals: MoneyTotals;
  record_count: number;
  series: Array<{ start: string; end: string; income: number; expense: number; balance: number }>;
  by_category: Record<MoneyKind, CategoryShare[]>;
}

// -----------------------------------------------------------------------------
// 운동 (핏)
// -----------------------------------------------------------------------------
export type Measure = 'weight_reps' | 'reps' | 'duration';

export interface Exercise {
  id: number;
  category_id: number;
  name: string;
  measure: Measure;
  /** 마지막으로 이 종목을 한 날 (기록이 없으면 null) — 종목 목록에서만 온다 */
  last_date?: string | null;
  /** 이 종목을 기록한 횟수 — 종목 목록에서만 온다 */
  session_count?: number;
  /** 시간으로 적는 종목을 1분 했을 때의 소모 칼로리 (내 체중으로 서버가 계산). 그 밖의 종목은 null */
  kcal_per_min?: number | null;
}

/** 추천 종목 하나. owned_id 가 있으면 이미 내 종목이다 */
export interface CatalogItem {
  name: string;
  measure: Measure;
  owned_id: number | null;
  kcal_per_min: number | null;
}

/** 추천 종목 묶음 (부위별). cardio 는 유산소 */
export interface CatalogGroup {
  name: string;
  cardio: boolean;
  items: CatalogItem[];
}

export interface WorkoutCategory {
  id: number;
  name: string;
  sort_order: number;
  exercises: Exercise[];
}

export interface WorkoutSet {
  set_no: number;
  weight_kg: number | null;
  reps: number | null;
  duration_sec: number | null;
}

export interface WorkoutSession {
  id: number;
  performed_at: string;
  time_kst: string;
  local_date: string;
  memo: string | null;
  /** 직접 적은 소모 칼로리 (시간으로 적는 종목만). null 이면 서버가 시간으로 계산한다 */
  kcal_input: number | null;
  exercise: { id: number; name: string; measure: Measure; deleted: boolean; category_id: number; category_name: string };
  sets: WorkoutSet[];
  volume_kg: number;
}

/** 그날의 운동 정리 (운동 종료를 누를 때 만든다) */
export interface WorkoutSummary {
  date: string;
  duration_sec: number;
  total_sets: number;
  /** 총 볼륨 = Σ 무게 × 횟수 (기록에서 계산) */
  volume_kg: number;
  /** 소모 칼로리(순 소모) 추정치. 공식으로 계산한 값이다 */
  kcal: number;
  /** 코치의 한마디 */
  note: string | null;
  /** ai = 코치의 한마디가 있다, rule = 없다 */
  source: 'ai' | 'rule';
}

/** 그날의 소모 칼로리(순 소모)와 계산 내역. 내역의 합이 kcal 이다 */
export interface WorkoutBurn {
  kcal: number;
  /** 근력 운동: 세트 × 세트당 기본 소모(스쿼트·데드리프트는 1.6배) + 볼륨 1,000kg 당 2.461kcal */
  strength: {
    sets: number;
    big_sets: number;
    base_per_set: number;
    base_kcal: number;
    volume_kg: number;
    volume_kcal: number;
    /** false = 프로필이 없어 연구 평균으로 어림했다 */
    from_profile: boolean;
  } | null;
  /** 시간으로 적은 종목: 합계 시간과 소모. entered_kcal 은 그 가운데 직접 적은 값의 합 */
  cardio: { sec: number; kcal: number; entered_kcal: number } | null;
}

export interface WorkoutDayResponse {
  date: string;
  today: string;
  sessions: WorkoutSession[];
  totals: { sessions: number; sets: number; volume_kg: number };
  summary: WorkoutSummary | null;
  /** 그날의 소모 칼로리. 기록이 있으면 항상 온다 (타이머를 쓰지 않았어도 같은 공식으로 계산한다) */
  burn: WorkoutBurn | null;
  /** 진행 중인 운동 (운동 시작을 누른 상태). 없으면 null */
  active_timer: { started_at: string; local_date: string } | null;
  /** 종목 id → 그날 전에 든 가장 무거운 세트 (횟수만 적는 종목은 가장 많이 한 횟수) */
  bests: Record<string, PreviousBest>;
}

export interface PreviousBest {
  weight_kg: number | null;
  reps: number;
  date: string;
}

export interface WorkoutStatsResponse {
  range: StatRange;
  from: string;
  to: string;
  workout_days: number;
  total_sessions: number;
  total_sets: number;
  total_volume_kg: number;
  days: Array<{ date: string; sessions: number; sets: number; volume_kg: number }>;
  by_exercise: Array<{
    exercise_id: number;
    name: string;
    measure: Measure;
    category_name: string;
    sessions: number;
    sets: number;
    volume_kg: number;
    total_reps: number;
    total_duration_sec: number;
    best_weight_kg: number | null;
  }>;
}

// -----------------------------------------------------------------------------
// 홈 / 가져오기
// -----------------------------------------------------------------------------
export interface HomeToday {
  today: string;
  money_enabled: boolean;
  money: { today_income: number; today_expense: number; month_income: number; month_expense: number } | null;
  fit: {
    kcal: number;
    target_kcal: number | null;
    meal_count: number;
    items_missing_grams: number;
    exercised: boolean;
    workout_sessions: number;
    workout_sets: number;
    today_weight_kg: number | null;
    latest_weight_kg: number | null;
    latest_weight_date: string | null;
  };
}

export interface ImportResult {
  already_imported: boolean;
  imported: { records: number; sessions: number; weights: number; categories: number; exercises: number };
  skipped: { future: number; invalid: number; duplicates: number; weights_existing: number };
}
