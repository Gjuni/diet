import type { Exercise, Measure, PreviousBest, WorkoutCategory, WorkoutSession, WorkoutSet } from '../../api/types';
import { fmtDuration, n2 } from '../../lib/format';

/** 유산소 종목이 들어가는 카테고리 이름 (서버의 추천 종목 목록과 같다) */
export const CARDIO_GROUP = '유산소';

export const MEASURE_LABEL: Record<Measure, string> = {
  weight_reps: '무게 × 횟수',
  reps: '횟수',
  duration: '시간',
};

/** 세트 한 줄 요약: '60kg × 10회', '15회', '30분' */
export function setText(measure: Measure, s: WorkoutSet): string {
  if (measure === 'duration') return fmtDuration(s.duration_sec ?? 0);
  if (measure === 'reps' || s.weight_kg === null) return `${s.reps ?? 0}회`;
  return `${n2(s.weight_kg)}kg × ${s.reps ?? 0}회`;
}

/**
 * 종목 한 줄 요약 (기록에서 바로 계산한다): '3세트 · 60kg × 10회', 세트마다 다르면 '4세트 · 60kg × 10회 외'
 * 볼륨은 여기 적지 않는다 — 운동 정리에서 한 번에 보여 준다.
 */
export function sessionLine(session: WorkoutSession): string {
  const first = session.sets[0];
  if (!first) return '0세트';
  const head = setText(session.exercise.measure, first);
  // 유산소처럼 시간을 한 번만 적은 기록은 "1세트"를 붙이지 않는다: '30분'
  if (session.exercise.measure === 'duration' && session.sets.length === 1) return head;
  const same = session.sets.every((s) => setText(session.exercise.measure, s) === head);
  return `${session.sets.length}세트 · ${head}${same ? '' : ' 외'}`;
}

/**
 * 세트를 한 순서대로, 같은 내용이 이어지면 하나로 묶는다: [{ text: '60kg × 10회', count: 3 }, { text: '70kg × 8회', count: 1 }]
 * 운동 기록 화면에서 종목마다 무엇을 했는지 크게 보여 줄 때 쓴다.
 */
export function setGroups(session: WorkoutSession): Array<{ text: string; count: number }> {
  const groups: Array<{ text: string; count: number }> = [];
  for (const s of session.sets) {
    const text = setText(session.exercise.measure, s);
    const last = groups[groups.length - 1];
    if (last && last.text === text) last.count += 1;
    else groups.push({ text, count: 1 });
  }
  return groups;
}

// -----------------------------------------------------------------------------
// 종목 찾기: 이름을 치면 예전에 했던 종목부터 보여 준다
// -----------------------------------------------------------------------------
const CHOSEONG = ['ㄱ', 'ㄲ', 'ㄴ', 'ㄷ', 'ㄸ', 'ㄹ', 'ㅁ', 'ㅂ', 'ㅃ', 'ㅅ', 'ㅆ', 'ㅇ', 'ㅈ', 'ㅉ', 'ㅊ', 'ㅋ', 'ㅌ', 'ㅍ', 'ㅎ'];

/** 한글 음절을 초성으로 바꾼다 ('벤치프레스' → 'ㅂㅊㅍㄹㅅ'). 한글이 아닌 글자는 그대로 둔다 */
export function choseong(text: string): string {
  return Array.from(text)
    .map((ch) => {
      const code = ch.charCodeAt(0) - 0xac00;
      return code >= 0 && code <= 11171 ? CHOSEONG[Math.floor(code / 588)]! : ch;
    })
    .join('');
}

/** 비교용: 띄어쓰기를 없애고 소문자로 */
export const normalizeName = (text: string) => text.replace(/\s+/g, '').toLowerCase();

/** 운동 시간 표기: 분 단위로 반올림하고, 아주 짧아도 1분으로 적는다 */
export const minutesText = (sec: number) => fmtDuration(Math.max(60, Math.round(sec / 60) * 60));

/** 이전 최대 한 줄: '60kg × 6회', 횟수만 적는 종목은 '15회' */
export const bestText = (b: PreviousBest): string => (b.weight_kg === null ? `${b.reps}회` : `${n2(b.weight_kg)}kg × ${b.reps}회`);

// -----------------------------------------------------------------------------
// 세트 입력 → 저장할 값
// -----------------------------------------------------------------------------
/** 세트 입력 줄 (칸에 적힌 글자 그대로) */
export interface SetDraft {
  weight: string;
  reps: string;
  min: string;
  sec: string;
}

const toNum = (v: string) => Number(v.replace(',', '.'));

/**
 * 적은 줄 가운데 저장할 세트만 고른다.
 *  - **횟수를 적지 않은 세트는 기록하지 않는다** (무게만 적은 줄은 아직 하지 않은 세트다). 시간 종목은 시간을 적지 않은 줄.
 *  - 횟수는 적었는데 무게가 없거나 값이 범위를 벗어난 줄이 있으면 무엇이 빠졌는지 알려 준다(error). 부르는 쪽은 고칠 때까지 저장을 미룬다.
 */
export function setsToSave(measure: Measure, drafts: SetDraft[]): { sets: Array<Record<string, number>>; error: string | null } {
  const sets: Array<Record<string, number>> = [];
  let error: string | null = null;
  drafts.forEach((d, i) => {
    const bad = (message: string) => {
      error ??= `${i + 1}세트: ${message}`;
    };
    if (measure === 'duration') {
      if (!d.min.trim() && !d.sec.trim()) return;
      const total = (d.min.trim() ? toNum(d.min) : 0) * 60 + (d.sec.trim() ? toNum(d.sec) : 0);
      if (!Number.isInteger(total) || total < 1 || total > 86_400) return bad('시간은 1초 이상 24시간 이하로 적어 주세요.');
      sets.push({ duration_sec: total });
      return;
    }
    if (!d.reps.trim()) return;
    const reps = toNum(d.reps);
    if (!Number.isInteger(reps) || reps < 1 || reps > 1000) return bad('횟수는 1~1000 사이 정수로 적어 주세요.');
    if (measure === 'reps') {
      sets.push({ reps });
      return;
    }
    if (!d.weight.trim()) return bad('무게를 적어 주세요.');
    const weight = toNum(d.weight);
    if (!(weight > 0 && weight <= 1000)) return bad('무게는 0보다 크고 1000kg 이하로 적어 주세요.');
    sets.push({ weight_kg: weight, reps });
  });
  return { sets, error };
}

/** 저장하지 못한 것을 둔 채 닫으려 했을 때 오류 아래에 붙는 말 */
export const LEAVE_HINT = '한 번 더 닫으면 저장하지 않고 닫아요.';

/** 숫자만 받는 칸의 값 → 정수 (비었으면 null, 숫자가 아니면 NaN) */
export const toInt = (text: string): number | null => {
  const t = text.trim();
  if (t === '') return null;
  return /^\d+$/.test(t) ? Number(t) : NaN;
};

const ONLY_CHOSEONG = /^[ㄱ-ㅎ]+$/;

/**
 * 이름이 검색어에 맞는지. 띄어쓰기와 대소문자는 무시하고, 초성만 쳐도 찾는다 ('ㅂㅊ' → 벤치프레스).
 * 0 = 안 맞음, 3 = 이름이 같음, 2 = 검색어로 시작함, 1 = 검색어가 들어 있음
 */
export function matchScore(name: string, query: string): 0 | 1 | 2 | 3 {
  const q = normalizeName(query);
  if (!q) return 1;
  const n = normalizeName(name);
  const target = ONLY_CHOSEONG.test(q) ? choseong(n) : n;
  if (target === q) return 3;
  if (target.startsWith(q)) return 2;
  return target.includes(q) ? 1 : 0;
}

export interface ExerciseSuggestion {
  exercise: Exercise;
  categoryName: string;
}

/**
 * 종목 추천 목록.
 *  - 검색어가 없으면: 예전에 했던 종목을 최근에 한 순서로, 남는 자리는 아직 안 해 본 종목으로 채운다.
 *  - 검색어가 있으면: 잘 맞는 순서(같음 > 시작 > 포함), 같으면 최근에 한 순서.
 */
export function suggestExercises(categories: WorkoutCategory[], query: string, limit = 8): ExerciseSuggestion[] {
  const all = categories.flatMap((c) => c.exercises.map((exercise) => ({ exercise, categoryName: c.name })));
  const recency = (a: ExerciseSuggestion, b: ExerciseSuggestion) =>
    (b.exercise.last_date ?? '').localeCompare(a.exercise.last_date ?? '') || (b.exercise.session_count ?? 0) - (a.exercise.session_count ?? 0);
  if (!normalizeName(query)) return [...all].sort(recency).slice(0, limit);
  return all
    .map((s) => ({ s, score: matchScore(s.exercise.name, query) }))
    .filter((x) => x.score > 0)
    .sort((a, b) => b.score - a.score || recency(a.s, b.s))
    .slice(0, limit)
    .map((x) => x.s);
}

/** 같은 이름의 종목이 이미 있는지 (띄어쓰기·대소문자 무시) */
export function findExerciseByName(categories: WorkoutCategory[], name: string): Exercise | null {
  const n = normalizeName(name);
  if (!n) return null;
  return categories.flatMap((c) => c.exercises).find((e) => normalizeName(e.name) === n) ?? null;
}
