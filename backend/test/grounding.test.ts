import { describe, expect, it } from 'vitest';
import { mealChecks, mealFlagsConsistent } from '../src/services/coach.js';
import { citedNumbers, collectFacts, GUIDELINE_FACTS, numberMatches, ungroundedNumbers, unitOfKey, withFacts } from '../src/services/grounding.js';
import { weeklyRuleReason } from '../src/services/weeklyAdjustment.js';

describe('AI 문장의 숫자가 입력에 근거한 값인지 확인한다', () => {
  const payload = {
    profile: { age: 30, height_cm: 175, current_weight_kg: 80.4 },
    targets: { kcal: 1900, carbs_g: 190, protein_g: 143, fat_g: 63 },
    meal: {
      time: '12:30',
      totals: { carbs_g: 95.4, protein_g: 8.4, fat_g: 12, kcal: 523.2 },
      items: [{ name: '비빔밥 2인분', grams: 450 }],
      checks: { carbs_of_day_target_pct: 50, carbs_high: true },
    },
    day: { meal_count: 5, remaining: { kcal: -112.5, protein_g: 61.2 } },
    macro_ratio: { carbs: 40, protein: 30, fat: 30 },
  };
  const facts = collectFacts(payload);

  it('입력의 숫자를 단위별로 모은다: 단위는 키 이름으로 안다', () => {
    expect([unitOfKey('protein_g'), unitOfKey('grams'), unitOfKey('fiber_g_estimate')]).toEqual(['g', 'g', 'g']);
    expect([unitOfKey('target_kcal'), unitOfKey('kcal'), unitOfKey('weekly_reduction_kcal')]).toEqual(['kcal', 'kcal', 'kcal']);
    expect([unitOfKey('volume_kg'), unitOfKey('current_weight_kg')]).toEqual(['kg', 'kg']);
    expect([unitOfKey('deficit_pct'), unitOfKey('carbs_of_meal_kcal_pct'), unitOfKey('macro_ratio')]).toEqual(['%', '%', '%']);
    expect([unitOfKey('sets'), unitOfKey('duration_min')]).toEqual(['세트', '분']);
    expect([unitOfKey('age'), unitOfKey('height_cm'), unitOfKey('meal_count'), unitOfKey('reps'), unitOfKey('weeks_to_floor')]).toEqual([null, null, null, null, null]);

    expect(facts.g).toEqual(expect.arrayContaining([190, 143, 63, 95.4, 8.4, 12, 450, 61.2]));
    expect(facts.kcal).toEqual(expect.arrayContaining([1900, 523.2, 112.5])); // 음수는 크기만
    expect(facts.kg).toEqual([80.4]);
    expect(facts['%']).toEqual(expect.arrayContaining([50, 40, 30])); // 비율 묶음 안의 숫자도 %
    // 나이·키·끼니 수는 어떤 단위의 사실도 아니다. 문자열("비빔밥 2인분", "12:30") 속 숫자도 보지 않는다
    expect(Object.values(facts).flat()).not.toContain(175);
    expect(Object.values(facts).flat()).not.toContain(5);
    expect(Object.values(facts).flat()).not.toContain(2);
  });

  it('반올림한 값은 같은 값으로 본다', () => {
    expect(numberMatches(8, 8.4)).toBe(true);
    expect(numberMatches(95, 95.4)).toBe(true);
    expect(numberMatches(520, 523.2)).toBe(true);
    expect(numberMatches(1900, 1912)).toBe(true);
    expect(numberMatches(0.5, 0.46)).toBe(true);
    expect(numberMatches(18, 8.4)).toBe(false);
    expect(numberMatches(600, 523.2)).toBe(false);
    expect(numberMatches(0.9, 0.46)).toBe(false);
    expect(numberMatches(140, 143)).toBe(false);
  });

  it('입력에 있는 숫자만 쓴 문장은 통과한다', () => {
    expect(ungroundedNumbers('탄수화물이 95g 으로 많았어요. 다음 끼니는 밥을 반 공기로 줄여 보세요.', facts)).toEqual([]);
    expect(ungroundedNumbers('단백질이 8g 뿐이에요. 오늘 목표까지 61g 남았어요.', facts)).toEqual([]);
    expect(ungroundedNumbers('이 끼니가 약 520kcal 였고, 하루 목표 1,900kcal 를 113kcal 넘었어요.', facts)).toEqual([]);
    expect(ungroundedNumbers('탄수화물이 하루 목표의 50% 였어요.', facts)).toEqual([]);
  });

  it('입력에 없는 숫자를 쓰면 잡아낸다 — 다른 단위의 값과 우연히 같아도 통과하지 않는다', () => {
    expect(ungroundedNumbers('탄수화물이 140g 으로 많았어요.', facts).map((b) => b.text)).toEqual(['140g']);
    expect(ungroundedNumbers('체지방률이 22% 라서 단백질 8g 은 부족해요.', facts).map((b) => b.text)).toEqual(['22%']);
    expect(ungroundedNumbers('오늘 2,400kcal 를 드셨어요.', facts).map((b) => b.text)).toEqual(['2,400kcal']);
    expect(ungroundedNumbers('체중이 71.5kg 이에요.', facts).map((b) => b.text)).toEqual(['71.5kg']);
    // 50 은 비율(%)로만 있다. 5 는 끼니 수일 뿐이다
    expect(ungroundedNumbers('단백질이 50g 이었어요.', facts).map((b) => b.text)).toEqual(['50g']);
    expect(ungroundedNumbers('단백질이 5g 뿐이에요.', facts).map((b) => b.text)).toEqual(['5g']);
    // 서버가 확정한 값과 일반 지침의 숫자는 더해 줄 수 있다
    expect(ungroundedNumbers('하루 2,150kcal 를 권해요. 체지방 1kg 은 약 7,700kcal 예요.', withFacts(facts, { kcal: [2150] }, GUIDELINE_FACTS)).map((b) => b.text)).toEqual([]);
  });

  it('일반 지침(범위, "~당")과 단위 없는 숫자는 사용자의 기록이 아니므로 보지 않는다', () => {
    expect(citedNumbers('보통 하루 300~500kcal 줄여요. 단백질은 한 끼 20g~40g, 체중 1kg 당 1.6g 이 좋아요.', ['kcal', 'kg', 'g'])).toEqual([{ value: 1.6, unit: 'g', text: '1.6g' }]);
    expect(citedNumbers('주 3회, 2주 동안 달걀 2개를 더해 보세요.', ['kcal', 'kg', 'g', '%'])).toEqual([]);
    expect(citedNumbers('3분의 1 만 드세요. 3분할로 60분 운동했어요.', ['분'])).toEqual([{ value: 60, unit: '분', text: '60분' }]);
    // kg 과 g, kcal 을 헷갈리지 않는다
    expect(citedNumbers('80kg 에 120g, 500kcal', ['kcal', 'kg', 'g']).map((c) => `${c.value}${c.unit}`).sort()).toEqual(['120g', '500kcal', '80kg']);
  });
});

describe('끼니 기준: 숫자로 정해지는 판정은 서버가 계산한다', () => {
  const targets = { kcal: 2000, carbs_g: 200, protein_g: 150, fat_g: 67 };

  it('탄수화물·지방·칼로리 과다는 비율로 정해진다', () => {
    const c = mealChecks({ carbs_g: 95, protein_g: 8, fat_g: 10, kcal: 502 }, { kcal: 900 }, targets, 'lunch');
    expect(c).toMatchObject({ carbs_of_day_target_pct: 48, carbs_of_meal_kcal_pct: 76, carbs_high: true, fat_high: false, kcal_high: false, protein_under_15g: true });
    const light = mealChecks({ carbs_g: 40, protein_g: 30, fat_g: 15, kcal: 415 }, { kcal: 2100 }, targets, 'dinner');
    expect(light).toMatchObject({ carbs_high: false, fat_high: false, kcal_high: true, protein_under_15g: false }); // 그날 합계가 목표를 넘음
    expect(mealChecks({ carbs_g: 20, protein_g: 3, fat_g: 2, kcal: 110 }, { kcal: 110 }, targets, 'snack').protein_under_15g).toBe(false); // 간식은 단백질로 지적하지 않는다
  });

  it('코치의 판정이 계산과 어긋나면 그 답은 쓰지 않는다', () => {
    const c = mealChecks({ carbs_g: 40, protein_g: 30, fat_g: 15, kcal: 415 }, { kcal: 900 }, targets, 'lunch');
    expect(mealFlagsConsistent(['carbs_high'], c)).toBe(false);
    expect(mealFlagsConsistent(['fiber_low', 'protein_low'], c)).toBe(true); // 식이섬유·단백질 뒤처짐은 코치의 판단
    expect(mealFlagsConsistent([], c)).toBe(true);
  });
});

describe('주간 조정: AI 설명을 쓸 수 없을 때의 문장', () => {
  it('확정된 숫자만 말한다', () => {
    expect(weeklyRuleReason(1900, 1900)).toBe('지난주 기록을 살펴보고 이번 주 하루 목표는 1,900kcal 로 그대로 두었어요.');
    expect(weeklyRuleReason(1900, 1850)).toBe('지난주 기록을 살펴보고 이번 주 하루 목표를 1,900kcal 에서 1,850kcal 로 50kcal 낮췄어요.');
    expect(weeklyRuleReason(1400, 1500)).toContain('100kcal 높였어요');
  });
});
