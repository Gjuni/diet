import { queryOne, type Db } from '../db.js';
import {
  bmi,
  bmrMifflin,
  initialTargetKcal,
  macroTargetGrams,
  minTargetKcal,
  round1,
  tdee,
  type ActivityLevel,
  type GoalType,
  type MacroRatio,
  type Sex,
} from '../lib/nutrition.js';
import { ageOn } from '../lib/time.js';

export interface ProfileRow {
  user_id: string;
  sex: Sex;
  birth_date: string;
  height_cm: number;
  start_weight_kg: number;
  goal_weight_kg: number;
  activity_level: ActivityLevel;
  goal_type: GoalType;
  target_kcal: number;
  target_carbs_pct: number;
  target_protein_pct: number;
  target_fat_pct: number;
  /** 매주 월요일 하루 목표에서 줄일 폭 (0 = 줄이지 않음) */
  weekly_reduction_kcal: number;
  /** 사용자가 입력한 기초대사량 / 활동대사량(하루 총 소비). null 이면 공식으로 계산한다 */
  bmr_kcal_input: number | null;
  tdee_kcal_input: number | null;
  created_at: Date;
  updated_at: Date;
}

export interface ProfileInput {
  sex: Sex;
  birth_date: string;
  height_cm: number;
  start_weight_kg: number;
  goal_weight_kg: number;
  activity_level: ActivityLevel;
  goal_type: GoalType;
  macro_ratio?: MacroRatio;
}

export interface Metrics {
  age: number;
  current_weight_kg: number;
  bmi: number;
  /** 실제로 쓰는 값: 사용자가 입력했으면 그 값, 아니면 공식 */
  bmr: number;
  tdee: number;
  bmr_source: 'input' | 'formula';
  tdee_source: 'input' | 'formula';
  /** 공식(Mifflin-St Jeor × 활동 계수)으로 계산한 값 — 입력 칸의 참고값 */
  bmr_formula: number;
  tdee_formula: number;
  min_target_kcal: number;
}

export interface Energy {
  /** 반올림하지 않은 값 */
  bmr: number;
  tdee: number;
  bmrFormula: number;
  tdeeFormula: number;
  bmrSource: 'input' | 'formula';
  tdeeSource: 'input' | 'formula';
}

type EnergyProfile = Pick<ProfileRow, 'sex' | 'birth_date' | 'height_cm' | 'start_weight_kg' | 'activity_level'> &
  Partial<Pick<ProfileRow, 'bmr_kcal_input' | 'tdee_kcal_input'>>;

/**
 * 기초대사량 / 활동대사량(하루 총 소비).
 *  - 사용자가 입력한 값이 있으면 그 값을 쓴다 (인바디 같은 측정값이 공식보다 정확하다).
 *  - 기초대사량만 입력했으면 활동대사량은 그 값 × 활동 계수.
 *  - 입력한 활동대사량이 기초대사량보다 작으면(저장 뒤 체중이 바뀐 경우 등) 기초대사량으로 올린다.
 */
export function energyOf(p: EnergyProfile, currentWeightKg: number | null, today: string): Energy {
  const bmrFormula = bmrMifflin({
    sex: p.sex,
    weightKg: currentWeightKg ?? p.start_weight_kg,
    heightCm: p.height_cm,
    age: ageOn(p.birth_date, today),
  });
  const tdeeFormula = tdee(bmrFormula, p.activity_level);
  const bmrInput = p.bmr_kcal_input ?? null;
  const tdeeInput = p.tdee_kcal_input ?? null;
  const bmr = bmrInput ?? bmrFormula;
  const tdeeValue = tdeeInput ?? (bmrInput === null ? tdeeFormula : tdee(bmrInput, p.activity_level));
  return {
    bmr,
    tdee: Math.max(tdeeValue, bmr),
    bmrFormula,
    tdeeFormula,
    bmrSource: bmrInput === null ? 'formula' : 'input',
    tdeeSource: tdeeInput === null ? 'formula' : 'input',
  };
}

export async function getProfile(db: Db, userId: string): Promise<ProfileRow | null> {
  return queryOne<ProfileRow>(db, `SELECT * FROM user_profiles WHERE user_id = $1`, [userId]);
}

/** 가장 최근(오늘 이하) 체중 기록 */
export async function getLatestWeight(db: Db, userId: string, today: string): Promise<number | null> {
  const row = await queryOne<{ weight_kg: number }>(
    db,
    `SELECT weight_kg FROM daily_logs
      WHERE user_id = $1 AND local_date <= $2 AND weight_kg IS NOT NULL
      ORDER BY local_date DESC LIMIT 1`,
    [userId, today],
  );
  return row?.weight_kg ?? null;
}

export function ratioOf(p: Pick<ProfileRow, 'target_carbs_pct' | 'target_protein_pct' | 'target_fat_pct'>): MacroRatio {
  return { carbs: p.target_carbs_pct, protein: p.target_protein_pct, fat: p.target_fat_pct };
}

export function computeMetrics(p: EnergyProfile, currentWeightKg: number | null, today: string): Metrics {
  const weight = currentWeightKg ?? p.start_weight_kg;
  const e = energyOf(p, currentWeightKg, today);
  return {
    age: ageOn(p.birth_date, today),
    current_weight_kg: weight,
    bmi: bmi(weight, p.height_cm),
    bmr: Math.round(e.bmr),
    tdee: Math.round(e.tdee),
    bmr_source: e.bmrSource,
    tdee_source: e.tdeeSource,
    bmr_formula: Math.round(e.bmrFormula),
    tdee_formula: Math.round(e.tdeeFormula),
    min_target_kcal: minTargetKcal(p.sex, e.bmr),
  };
}

export function serializeProfile(p: ProfileRow) {
  const ratio = ratioOf(p);
  return {
    sex: p.sex,
    birth_date: p.birth_date,
    height_cm: p.height_cm,
    start_weight_kg: p.start_weight_kg,
    goal_weight_kg: p.goal_weight_kg,
    activity_level: p.activity_level,
    goal_type: p.goal_type,
    target_kcal: p.target_kcal,
    weekly_reduction_kcal: p.weekly_reduction_kcal,
    bmr_kcal_input: p.bmr_kcal_input,
    tdee_kcal_input: p.tdee_kcal_input,
    macro_ratio: ratio,
    target_macros_g: macroTargetGrams(p.target_kcal, ratio),
    updated_at: p.updated_at,
  };
}

/**
 * 프로필 생성/수정.
 *  - 처음 생성할 때는 항상 Mifflin-St Jeor → TDEE → (감량 -500 / 증량 +300) 로 목표 칼로리를 계산한다.
 *    (그 뒤로는 사용자가 목표 칼로리 화면에서 직접 정한다: saveTarget)
 *  - 수정할 때는 recalculateTarget 이 true 일 때만 다시 계산한다(사용자가 정한 목표를 함부로 덮어쓰지 않도록).
 */
export async function upsertProfile(
  db: Db,
  userId: string,
  input: ProfileInput,
  opts: { recalculateTarget: boolean; today: string },
): Promise<ProfileRow> {
  const existing = await queryOne<ProfileRow>(db, `SELECT * FROM user_profiles WHERE user_id = $1 FOR UPDATE`, [userId]);
  const latestWeight = existing ? await getLatestWeight(db, userId, opts.today) : null;
  const ratio = input.macro_ratio ?? (existing ? ratioOf(existing) : { carbs: 40, protein: 30, fat: 30 });

  let targetKcal = existing?.target_kcal;
  if (!existing || opts.recalculateTarget) {
    // 사용자가 입력해 둔 기초대사량 / 활동대사량이 있으면 그 값으로 계산한다
    const e = energyOf(
      { ...input, bmr_kcal_input: existing?.bmr_kcal_input ?? null, tdee_kcal_input: existing?.tdee_kcal_input ?? null },
      latestWeight,
      opts.today,
    );
    targetKcal = initialTargetKcal({ sex: input.sex, bmr: e.bmr, tdee: e.tdee, goal: input.goal_type });
  }

  const row = await queryOne<ProfileRow>(
    db,
    `INSERT INTO user_profiles (user_id, sex, birth_date, height_cm, start_weight_kg, goal_weight_kg,
                                activity_level, goal_type, target_kcal,
                                target_carbs_pct, target_protein_pct, target_fat_pct)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12)
     ON CONFLICT (user_id) DO UPDATE SET
       sex = EXCLUDED.sex, birth_date = EXCLUDED.birth_date, height_cm = EXCLUDED.height_cm,
       start_weight_kg = EXCLUDED.start_weight_kg, goal_weight_kg = EXCLUDED.goal_weight_kg,
       activity_level = EXCLUDED.activity_level, goal_type = EXCLUDED.goal_type,
       target_kcal = EXCLUDED.target_kcal,
       target_carbs_pct = EXCLUDED.target_carbs_pct, target_protein_pct = EXCLUDED.target_protein_pct,
       target_fat_pct = EXCLUDED.target_fat_pct
     RETURNING *`,
    [
      userId,
      input.sex,
      input.birth_date,
      round1(input.height_cm),
      round1(input.start_weight_kg),
      round1(input.goal_weight_kg),
      input.activity_level,
      input.goal_type,
      targetKcal,
      ratio.carbs,
      ratio.protein,
      ratio.fat,
    ],
  );
  return row!;
}

export interface TargetInput {
  target_kcal: number;
  weekly_reduction_kcal: number;
  bmr_kcal: number | null;
  tdee_kcal: number | null;
}

/**
 * 목표 칼로리 저장: 사용자가 정한 값을 그대로 저장한다 (코치의 추천은 화면에 안내할 뿐, 값을 바꾸지 않는다).
 * 프로필이 없으면 null.
 */
export async function saveTarget(db: Db, userId: string, input: TargetInput): Promise<ProfileRow | null> {
  return queryOne<ProfileRow>(
    db,
    `UPDATE user_profiles
        SET target_kcal = $2, weekly_reduction_kcal = $3, bmr_kcal_input = $4, tdee_kcal_input = $5
      WHERE user_id = $1
      RETURNING *`,
    [userId, input.target_kcal, input.weekly_reduction_kcal, input.bmr_kcal, input.tdee_kcal],
  );
}
