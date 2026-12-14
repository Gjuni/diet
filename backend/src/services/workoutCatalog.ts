import { query, queryOne, type Db } from '../db.js';
import { notFound } from '../lib/errors.js';
import type { Measure } from './defaults.js';
import { createCategory, createExercise, serializeExercise, type ExerciseRow } from './workoutService.js';

/**
 * 추천 종목: 운동을 잘 몰라도 이름을 치지 않고 눌러서 고를 수 있게, 헬스장에서 흔히 하는 종목을 부위별로 적어 둔 목록.
 *  - 사용자의 종목 표에 미리 넣어 두지 않는다 (목록이 길어진다). 고르는 순간 그 사용자의 종목으로 만든다.
 *  - 유산소는 시간으로 적는다. 소모 칼로리는 이름으로 고르는 MET (workoutSummary.durationMet) 으로 계산하므로,
 *    여기 이름은 그 표의 낱말과 맞춰 둔다.
 */
export interface CatalogGroup {
  name: string;
  /** 유산소: "유산소 기록"에서 종류로 고른다 */
  cardio: boolean;
  items: ReadonlyArray<{ name: string; measure: Measure }>;
}

const w = (name: string) => ({ name, measure: 'weight_reps' as const });
const r = (name: string) => ({ name, measure: 'reps' as const });
const d = (name: string) => ({ name, measure: 'duration' as const });

export const WORKOUT_CATALOG: ReadonlyArray<CatalogGroup> = [
  { name: '가슴', cardio: false, items: [w('벤치프레스'), w('인클라인 벤치프레스'), w('덤벨 프레스'), w('체스트 프레스 머신'), w('펙덱 플라이'), r('푸시업'), r('딥스')] },
  { name: '등', cardio: false, items: [w('랫풀다운'), w('시티드 로우'), w('바벨 로우'), w('덤벨 로우'), w('데드리프트'), r('턱걸이')] },
  { name: '하체', cardio: false, items: [w('스쿼트'), w('레그 프레스'), w('레그 익스텐션'), w('레그 컬'), w('런지'), w('힙 쓰러스트'), w('카프 레이즈')] },
  { name: '어깨', cardio: false, items: [w('오버헤드 프레스'), w('덤벨 숄더 프레스'), w('사이드 레터럴 레이즈'), w('페이스 풀'), w('리어 델트 플라이')] },
  { name: '팔', cardio: false, items: [w('바벨 컬'), w('덤벨 컬'), w('해머 컬'), w('케이블 푸시다운'), w('트라이셉스 익스텐션')] },
  { name: '코어', cardio: false, items: [d('플랭크'), r('크런치'), r('레그 레이즈'), r('행잉 레그 레이즈'), r('러시안 트위스트')] },
  { name: '유산소', cardio: true, items: [d('걷기'), d('빠르게 걷기'), d('러닝'), d('러닝머신'), d('실내 자전거'), d('스텝밀'), d('일립티컬'), d('로잉 머신'), d('줄넘기'), d('수영'), d('등산')] },
];

/** 이름 비교: 띄어쓰기와 대소문자는 무시한다 (화면의 종목 찾기와 같은 규칙) */
export const normalizeName = (text: string) => text.replace(/\s+/g, '').toLowerCase();

async function ownExercises(db: Db, userId: string): Promise<ExerciseRow[]> {
  return query<ExerciseRow>(db, `SELECT id, category_id, name, measure, deleted_at FROM exercises WHERE user_id = $1 AND deleted_at IS NULL ORDER BY id`, [userId]);
}

/**
 * 추천 종목 목록. owned_id: 이미 같은 이름의 내 종목이 있으면 그 id (없으면 null → 고를 때 만든다).
 * kcal_per_min: 시간으로 적는 종목을 1분 했을 때의 순 소모 (그 사용자의 체중으로 계산한 값).
 * mine: 그 사용자의 종목들 (종목 목록을 이미 읽었으면 그것을 넘긴다 — 다시 조회하지 않는다)
 */
export function catalogView(mine: ReadonlyArray<{ id: number; name: string }>, kcalPerMin: (name: string) => number) {
  const owned = new Map(mine.map((e) => [normalizeName(e.name), e.id]));
  return WORKOUT_CATALOG.map((g) => ({
    name: g.name,
    cardio: g.cardio,
    items: g.items.map((it) => ({
      name: it.name,
      measure: it.measure,
      owned_id: owned.get(normalizeName(it.name)) ?? null,
      kcal_per_min: it.measure === 'duration' ? kcalPerMin(it.name) : null,
    })),
  }));
}

/**
 * 추천 종목을 내 종목으로 만든다 (이미 같은 이름의 종목이 있으면 그것을 돌려준다).
 * 그 부위의 카테고리가 없으면 함께 만든다. 목록에 없는 이름은 404.
 */
export async function addFromCatalog(db: Db, userId: string, name: string) {
  const key = normalizeName(name);
  const group = WORKOUT_CATALOG.find((g) => g.items.some((it) => normalizeName(it.name) === key));
  const item = group?.items.find((it) => normalizeName(it.name) === key);
  if (!group || !item) throw notFound('추천 종목에 없는 이름입니다.');

  const existing = (await ownExercises(db, userId)).find((e) => normalizeName(e.name) === key);
  if (existing) return serializeExercise(existing);

  const category =
    (await queryOne<{ id: number }>(db, `SELECT id FROM workout_categories WHERE user_id = $1 AND name = $2 AND deleted_at IS NULL`, [userId, group.name])) ??
    (await createCategory(db, userId, group.name));
  return createExercise(db, userId, { categoryId: category.id, name: item.name, measure: item.measure });
}
