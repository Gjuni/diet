import { describe, expect, it } from 'vitest';
import { labelFromCopy, type LabelCopy } from '../src/services/labelCopy.js';
import { diffReadings, type RawLabel } from '../src/services/labelMath.js';

const col = (kcal: number | null, carbs: number | null = null, protein: number | null = null, fat: number | null = null) => ({ kcal, carbs_g: carbs, protein_g: protein, fat_g: fat });
const gemini = (over: Partial<RawLabel>): RawLabel => ({ serving_name: null, serving_grams: null, total_grams: null, per_serving: null, per_total: null, per_100: null, check: null, legible: true, ...over });
/** "이름=칸,칸" 으로 적은 줄 */
const copy = (columns: string[], ...rows: string[]): LabelCopy => ({ columns, rows: rows.map((r) => ({ name: r.split('=')[0]!, cells: (r.split('=')[1] ?? '').split(';').filter(Boolean) })) });

// 아래는 모두 nemotron-3.5-super-vl 이 실제 표 사진을 옮겨 적은 답이다 (2026-12-16)
const REAL = copy(
  ['1봉지당 1일 영양성분 기준치에 따른 비율', '총 내용량당'],
  '영양정보=총 내용량 74g(18.5g×4봉지);1봉지(18.5g)당 85kcal / 총 343kcal', '나트륨=85 mg 4%;338 mg 17%', '탄수화물=14 g 4%;54 g 17%', '당류=2 g 2%;9 g 9%', '지방=2.6 g 5%;11 g 20%',
  '트랜스지방=0 g;0 g', '포화지방=0.7 g 5%;2.8 g 19%', '콜레스테롤=4 mg 1%;14 mg 5%', '단백질=2 g 4%;7 g 13%',
);
const TWO = copy(
  ['1봉지당', '총 내용량당'],
  '총 내용량=총 내용량 165 g (55 g × 3봉지)', '열량=1봉지당 263 kcal;총 내용량당 789 kcal', '나트륨=285 mg;14 %;855 mg;43 %', '탄수화물=31.6 g;10 %;94.8 g;29 %', '당류=12 g;12 %;36 g;36 %',
  '지방=12.7 g;24 %;38.1 g;71 %', '포화지방=4 g;27 %;12 g;80 %', '단백질=5.8 g;11 %;17.4 g;32 %',
);

describe('옮겨 적은 표 → 숫자 (실제 답)', () => {
  it('두 열: 줄의 이름에 값이 붙어 있어도, % 가 같은 칸에 있어도 열마다 제 값을 뽑는다', () => {
    const g = gemini({ serving_grams: 18.5, total_grams: 74, per_serving: col(85, 14, 2, 2.6), per_total: col(343, 54, 7, 11) });
    const r = labelFromCopy(REAL, g)!;
    expect(r).toMatchObject({ serving_grams: 18.5, total_grams: 74, per_serving: col(85, 14, 2, 2.6), per_total: col(343, 54, 7, 11), legible: true });
    expect(diffReadings(g, r)).toEqual([]);
    // 같은 표를 "나트륨 85 mg" 처럼 이름 칸에 값을 넣어 적기도 한다
    const named = copy(['1봉지당', '총 내용량당'], '탄수화물 14 g=4%;54 g 17%', '지방 2.6 g=5%;11 g 20%', '포화지방 0.7 g=5%;2.8 g 19%', '단백질 2 g=4%;7 g 13%');
    expect(labelFromCopy(named, g)).toMatchObject({ per_serving: col(null, 14, 2, 2.6), per_total: col(null, 54, 7, 11) });
  });
  it('단백질을 옆 줄의 당류와 헷갈리지 않고, 포화·트랜스지방을 지방으로 읽지 않는다. 검산용 값도 뽑는다', () => {
    const g = gemini({ serving_grams: 55, total_grams: 165, per_serving: col(263, 31.6, 5.8, 12.7), per_total: col(789, 94.8, 17.4, 38.1) });
    const r = labelFromCopy(TWO, g)!;
    expect(diffReadings(g, r)).toEqual([]);
    expect(r.check).toMatchObject({ basis: 'serving', sugar_g: 12, sat_fat_g: 4, sodium_mg: 285, carbs_pct: 10, protein_pct: 11, fat_pct: 24 });
  });
  it.each<[string, LabelCopy, RawLabel]>([
    ['키오스크 (표 제목 없음)', copy([], '열량=255 kcal', '탄수화물=43.42 g', '단백질=12.18 g', '지방=10.27 g', '당류=30.1 g', '나트륨=120 mg'), gemini({ per_serving: col(255, 43.42, 12.18, 10.27) })],
    ['앱 상세', copy([], '칼로리=977 kcal', '탄수화물=121 g', '단백질=34 g', '지방=39 g'), gemini({ per_serving: col(977, 121, 34, 39) })],
    ['1개당', copy([], '열량=1개당 70 kcal', '탄수화물=9 g', '단백질=1 g', '지방=3.5 g'), gemini({ per_serving: col(70, 9, 1, 3.5) })],
    ['총 내용량과 제공량이 한 줄에', copy(['1회 제공량당', '함량', '기준치 비율'], '열량=총 내용량 450 g / 1회 제공량 150 g당 135 kcal', '나트륨=300 mg;15 %', '탄수화물=6 g;2 %', '당류=2 g;2 %', '지방=8 g;15 %', '포화지방=3 g;20 %', '단백질=9 g;16 %'), gemini({ serving_grams: 150, total_grams: 450, per_serving: col(135, 6, 9, 8) })],
    ['100ml당', copy([], '열량=총 내용량 500ml;100ml당 45kcal', '나트륨=20mg;1%', '탄수화물=11g;3%', '당류=10g;10%', '지방=0g;0%', '포화지방=0g;0%', '콜레스테롤=0mg;0%', '단백질=0.3g;1%'), gemini({ total_grams: 500, per_100: col(45, 11, 0.3, 0) })],
    ['총 내용량당', copy([], '열량=총 내용량 120g;520kcal', '나트륨=310mg;16%', '탄수화물=68g;21%', '당류=22g;22%', '지방=24g;44%', '트랜스지방=0g', '포화지방=12g;80%', '단백질=8g;15%'), gemini({ total_grams: 120, per_total: col(520, 68, 8, 24) })],
    ['총 10회 제공량(300g)', copy([], '영양정보=1회 제공량 30g;총 10회 제공량(300g)', '열량=1회 제공량당 150kcal', '나트륨=95mg;5%', '탄수화물=19g;6%', '당류=7g;7%', '지방=7g;13%', '단백질=2g;4%'), gemini({ serving_grams: 30, total_grams: 300, per_serving: col(150, 19, 2, 7) })],
    ['에리스리톨이 든 제로 음료', copy(['함량', '1일 영양성분 기준치에 대한 비율'], '열량=총 내용량 350 ml;15 kcal', '탄수화물=22 g;7 %', '당류=0 g;0 %', '에리스리톨=20 g', '지방=0 g;0 %', '단백질=0 g;0 %'), gemini({ total_grams: 350, per_total: col(15, 22, 0, 0), check: { basis: 'total', sugar_alcohol_g: 20 } })],
  ])('%s: Gemini 가 바르게 읽은 값과 다른 칸이 없다', (_n, c, g) => {
    const r = labelFromCopy(c, g)!;
    expect(r).not.toBeNull();
    expect(diffReadings(g, r)).toEqual([]);
  });
});

describe('대조로 쓸 수 있는지', () => {
  const good = gemini({ per_serving: col(255, 43.4, 12.2, 10.3) });
  it('숫자가 다르면 다르다고 나온다 (맞춰 주지 않는다)', () => {
    const r = labelFromCopy(copy([], '열량=255 kcal', '탄수화물=48.4 g', '단백질=12.2 g', '지방=10.3 g'), good)!;
    expect(diffReadings(good, r).map((d) => [d.field, d.b])).toEqual([['per_serving.carbs_g', 48.4]]);
  });
  it('Gemini 가 열의 종류를 다르게 적었어도 숫자가 맞는 자리에서 견준다. 두 열이 뒤바뀌어 보이지 않는다', () => {
    const asTotal = gemini({ per_total: col(255, 43.4, 12.2, 10.3) });
    expect(diffReadings(asTotal, labelFromCopy(copy(['1회 제공량당'], '열량=255 kcal', '탄수화물=43.4 g', '단백질=12.2 g', '지방=10.3 g'), asTotal)!)).toEqual([]);
    const two = gemini({ per_serving: col(85, 14, 2, 2.6), per_total: col(343, 54, 7, 11) });
    expect(diffReadings(two, labelFromCopy({ ...REAL, columns: [] }, two)!)).toEqual([]);
  });
  it('견줄 칸이 모자라면 대조하지 못한 것이다', () => {
    expect(labelFromCopy(copy([], '열량=255 kcal'), good)).toBeNull();
    expect(labelFromCopy(copy([], '열량=255 kcal', '탄수화물=43.4 g'), good)).toBeNull();
    expect(labelFromCopy(copy([], '지방=10.3 g'), gemini({}))).toBeNull();
    expect(labelFromCopy(copy([]), good)).toBeNull();
    // 열량만 있는 화면(메뉴의 열량)은 열량만 견준다
    expect(labelFromCopy(copy([], '열량=595 kcal'), gemini({ per_serving: col(595) }))).toMatchObject({ per_serving: col(595) });
  });
  it('읽지 못한 칸("?")은 비워 두고 옆 열의 값을 당겨 오지 않는다. 표 아래의 2,000kcal 은 열량이 아니다', () => {
    const two = gemini({ per_serving: col(85, 14, 2, 2.6), per_total: col(343, 54, 7, 11) });
    const r = labelFromCopy(copy(['1봉지당', '총 내용량당'], '열량=1봉지당 85 kcal;총 내용량당 343 kcal', '탄수화물=?;54 g', '지방=2.6 g;11 g', '단백질=2 g;7 g', '1일 영양성분 기준치에 대한 비율(%)은 2,000kcal 기준이므로=2,000kcal'), two)!;
    expect(r).toMatchObject({ per_serving: col(85, null, 2, 2.6), per_total: col(343, 54, 7, 11), legible: false });
    expect(labelFromCopy(copy([], '탄수화물=14 g', '지방=2.6 g', '단백질=2 g', '기준치=2,000kcal 기준이므로'), two)!.per_serving!.kcal).toBeNull();
  });
});
