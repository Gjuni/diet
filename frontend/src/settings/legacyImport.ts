/** 이전 짠핏(서버 연동 전 버전)이 이 브라우저에 남긴 데이터의 저장 키 */
export const LEGACY_KEY = 'jjanfit.v2';

export interface LegacySummary {
  /** 서버로 보낼 원본 (구조는 서버가 해석한다) */
  payload: Record<string, unknown>;
  money: number;
  workouts: number;
  weights: number;
}

/** 같은 브라우저에 이전 데이터가 있으면 읽어서 건수를 센다. 없거나 깨져 있으면 null. */
export function readLegacy(): LegacySummary | null {
  try {
    const raw = localStorage.getItem(LEGACY_KEY);
    if (!raw) return null;
    const payload = JSON.parse(raw) as unknown;
    if (!payload || typeof payload !== 'object' || Array.isArray(payload)) return null;
    const p = payload as Record<string, unknown>;
    const records = Array.isArray(p.records) ? (p.records as Array<{ kind?: unknown }>) : [];
    const weights = p.weights && typeof p.weights === 'object' ? Object.keys(p.weights as object).length : 0;
    const money = records.filter((r) => r?.kind === 'income' || r?.kind === 'expense').length;
    const workouts = records.filter((r) => r?.kind === 'workout').length;
    if (money + workouts + weights === 0) return null;
    return { payload: p, money, workouts, weights };
  } catch {
    return null;
  }
}

export function clearLegacy(): void {
  try {
    localStorage.removeItem(LEGACY_KEY);
  } catch {
    // 저장소를 쓸 수 없으면 지울 것도 없다.
  }
}
