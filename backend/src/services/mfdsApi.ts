import { config } from '../config.js';

/**
 * 식품의약품안전처 "식품영양성분DB정보" API (공공데이터포털 apis.data.go.kr/1471000/FoodNtrCpntDbInfo03). (docs/DECISIONS.md 49)
 *
 * 음식 영양성분 자료를 저장소에 파일로 두지 않고 여기서 받아 온다 — 식약처가 고치거나 더한 값이 그대로 따라온다.
 *  - 음식 묶음(가정식·외식·급식의 대표 음식 + 프랜차이즈 메뉴, 2만 줄쯤)은 통째로 받아 메모리에 둔다 (services/foodData.ts).
 *    응답이 한 번에 1~11초라서 사진을 분석할 때마다 부르지 않는다.
 *  - 가공식품(제품, 33만 줄)은 이름으로 찾을 때만 그때그때 부른다 (services/foodLookup.ts).
 * 보내는 것은 인증키와 음식·업체 이름뿐이다. 사용자에 관한 것은 보내지 않는다.
 * 인증키는 주소에 실어 보내야 하는 API 다 → 오류 기록에 주소를 남기지 않는다.
 */
export interface MfdsRow {
  name: string;
  /** 음식 / 가공식품 / 원재료성 */
  group: string;
  /** 품목대표(true) / 상용제품(false: 업체의 메뉴·제품) */
  representative: boolean;
  /** 식품대분류: 찌개 및 전골류, 빵 및 과자류 … */
  category: string;
  /** 식품기원 코드 (가정식·외식·급식·프랜차이즈를 가른다) */
  originCode: string | null;
  maker: string | null;
  /** 분석 / 산출 / 수집 */
  method: string | null;
  /** 영양값의 기준: 100g 이면 'g', 100mL 이면 'mL'. 그 밖의 기준이면 null (쓰지 않는다) */
  basis: 'g' | 'mL' | null;
  /** 아래는 기준량(100g·100mL)당. 비어 있으면 null */
  kcal: number | null;
  water: number | null;
  protein: number | null;
  fat: number | null;
  ash: number | null;
  carbs: number | null;
  sugar: number | null;
  /** 1인분·제품 1개의 무게 (g 또는 mL). 모르면 null */
  size: number | null;
  /** 제품의 1회 섭취참고량 (g 또는 mL). 숫자 하나로 적혀 있지 않으면 null */
  servingRef: number | null;
}

export class MfdsError extends Error {
  constructor(
    public readonly code: 'not_configured' | 'timeout' | 'http' | 'bad_response' | 'refused',
    message: string,
  ) {
    super(message);
    this.name = 'MfdsError';
  }
}

export interface MfdsQuery {
  /** 음식 이름의 일부 (FOOD_NM_KR) */
  name?: string;
  /** 업체 이름의 일부 (MAKER_NM) */
  maker?: string;
  /** 품목대표 / 상용제품 */
  cls?: '품목대표' | '상용제품';
  page?: number;
  /** 한 번에 받는 줄 수 (API 는 500 까지 준다) */
  rows?: number;
}

export interface MfdsDeps {
  fetchImpl?: typeof fetch;
  apiKey?: string;
  timeoutMs?: number;
  signal?: AbortSignal;
}

export const MFDS_MAX_ROWS = 500;

const num = (v: unknown): number | null => {
  if (typeof v === 'number') return Number.isFinite(v) ? v : null;
  if (typeof v !== 'string') return null;
  const s = v.trim();
  if (s === '' || s === '-' || s === '해당없음') return null;
  const n = Number(s.replace(/,/g, ''));
  return Number.isFinite(n) ? n : null;
};
const text = (v: unknown): string => (typeof v === 'string' ? v.replace(/\s+/g, ' ').trim() : '');

/** "230.000g", "591.000mL" → 230, 591. 기준량과 같은 100 이나 터무니없는 값은 null */
function sizeOf(v: unknown): number | null {
  const m = /^([\d.,]+)\s*(g|ml)$/i.exec(text(v));
  const n = m ? num(m[1]) : null;
  return n !== null && n > 0 && n <= 5_000 ? Math.round(n * 10) / 10 : null;
}

export function toMfdsRow(raw: unknown): MfdsRow | null {
  if (!raw || typeof raw !== 'object') return null;
  const r = raw as Record<string, unknown>;
  const name = text(r.FOOD_NM_KR);
  if (!name) return null;
  const basis = /^100\s*g$/i.test(text(r.SERVING_SIZE)) ? 'g' : /^100\s*ml$/i.test(text(r.SERVING_SIZE)) ? 'mL' : null;
  return {
    name,
    group: text(r.DB_GRP_NM),
    representative: text(r.DB_CLASS_NM) === '품목대표',
    category: text(r.FOOD_CAT1_NM),
    originCode: text(r.FOOD_OR_CD) || null,
    maker: text(r.MAKER_NM) || null,
    method: text(r.CRT_MTH_NM) || null,
    basis,
    kcal: num(r.AMT_NUM1),
    water: num(r.AMT_NUM2),
    protein: num(r.AMT_NUM3),
    fat: num(r.AMT_NUM4),
    ash: num(r.AMT_NUM5),
    carbs: num(r.AMT_NUM6),
    sugar: num(r.AMT_NUM7),
    size: sizeOf(r.Z10500),
    servingRef: sizeOf(text(r.NUTRI_AMOUNT_SERVING).replace(/\(g\)$/i, '')),
  };
}

export const mfdsConfigured = (deps: MfdsDeps = {}): boolean => (deps.apiKey ?? config.foodData.apiKey).length > 0;

/** 조건에 맞는 줄을 한 쪽 받는다. total = 조건에 맞는 전체 줄 수 */
export async function fetchMfds(query: MfdsQuery, deps: MfdsDeps = {}): Promise<{ total: number; rows: MfdsRow[] }> {
  const key = deps.apiKey ?? config.foodData.apiKey;
  if (!key) throw new MfdsError('not_configured', 'MFDS_FOOD_API_KEY 가 없습니다');
  const q = new URLSearchParams({ serviceKey: key, type: 'json', pageNo: String(query.page ?? 1), numOfRows: String(Math.min(query.rows ?? 100, MFDS_MAX_ROWS)) });
  if (query.name) q.set('FOOD_NM_KR', query.name);
  if (query.maker) q.set('MAKER_NM', query.maker);
  if (query.cls) q.set('DB_CLASS_NM', query.cls);
  const timeout = AbortSignal.timeout(deps.timeoutMs ?? config.foodData.timeoutMs);
  let res: Response;
  let body: string;
  try {
    res = await (deps.fetchImpl ?? fetch)(`${config.foodData.apiBase}/getFoodNtrCpntDbInq03?${q}`, { signal: deps.signal ? AbortSignal.any([deps.signal, timeout]) : timeout });
    body = await res.text();
  } catch (err) {
    // fetch 의 오류에는 주소(인증키 포함)가 들어 있을 수 있다 → 종류만 남긴다
    const name = (err as Error).name;
    throw new MfdsError(name === 'TimeoutError' || name === 'AbortError' ? 'timeout' : 'http', name === 'TimeoutError' ? '응답이 없습니다' : `요청 실패 (${name})`);
  }
  if (!res.ok) throw new MfdsError('http', `HTTP ${res.status}`);
  let json: { header?: { resultCode?: string; resultMsg?: string }; body?: { totalCount?: unknown; items?: unknown } };
  try {
    json = JSON.parse(body) as typeof json;
  } catch {
    // 인증키가 틀렸거나 한도를 넘으면 JSON 을 달라고 해도 XML 로 답한다
    const reason = /<returnAuthMsg>([^<]{1,80})</.exec(body)?.[1] ?? /<errMsg>([^<]{1,80})</.exec(body)?.[1] ?? 'JSON 이 아닌 응답';
    throw new MfdsError(/SERVICE_KEY|LIMITED|DEADLINE|ACCESS_DENIED/i.test(reason) ? 'refused' : 'bad_response', reason);
  }
  const code = json.header?.resultCode;
  if (code !== '00') throw new MfdsError('refused', `결과 코드 ${String(code ?? '없음').slice(0, 10)} ${String(json.header?.resultMsg ?? '').slice(0, 60)}`);
  const items = json.body?.items;
  const list = Array.isArray(items) ? items : items && typeof items === 'object' ? [items] : [];
  return { total: num(json.body?.totalCount) ?? 0, rows: list.flatMap((r) => toMfdsRow(r) ?? []) };
}
