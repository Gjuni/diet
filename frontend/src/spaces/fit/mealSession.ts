import { api, ApiError, errorMessage } from '../../api/client';
import type { AnalysisJob, MealSlot } from '../../api/types';
import { cropFile, resizeFile } from '../../lib/image';
import { patient } from '../../lib/patient';
import { draftFromAnalysis, emptyDraft, type DraftItem } from './ItemEditor';

/**
 * 적고 있는 식사 기록 하나 (사진 분석 중이거나, 음식을 확인·수정하는 중).
 *
 * 화면(MealNewPage) 밖에 둔다: 다른 탭이나 다른 공간에 다녀와도 분석이 이어지고, 적던 것이 그대로 있다.
 *  - 분석은 화면을 떠나도 계속 묻는다. 끝나면 결과가 여기에 들어와 있다. 취소는 "취소"를 눌렀을 때만 한다.
 *  - 페이지가 새로 열려도(다른 앱에 다녀와 브라우저가 다시 불러온 때) 이어지도록 이 탭의 sessionStorage 에도 적어 둔다:
 *    분석 작업의 번호와 적던 음식(글자와 숫자)만. **사진은 적지 않는다** — 메모리에서만 다루고, 분석이 끝나면 버린다.
 *  - 사용자마다 따로 둔다. 로그아웃하면 지운다. 하루가 지난 것은 되살리지 않는다.
 */
export interface MealSession {
  userId: string;
  /** 기록하는 날 (YYYY-MM-DD) */
  date: string;
  stage: 'analyzing' | 'review';
  /** 분석 중인 작업의 지금 상태 */
  job: AnalysisJob | null;
  /** 음식을 알아낸 분석 작업 (저장할 때 함께 보낸다). 직접 입력이면 null */
  jobId: string | null;
  /** 읽은 숫자를 다시 확인하는 단계인지 (표 영역을 잘라 다시 올리는 중) */
  verifying: boolean;
  /** 분석이 오래 걸리는 중인지 */
  slow: boolean;
  error: string | null;
  previewUrls: string[];
  drafts: DraftItem[];
  /** 펼쳐 놓은 음식 (한 번에 하나만) */
  openKey: string | null;
  source: 'ai' | 'manual';
  time: string;
  slot: MealSlot;
  slotTouched: boolean;
}

/** 새 기록을 시작할 때 화면이 정해 주는 것 */
export interface MealEntry {
  userId: string;
  date: string;
  time: string;
  slot: MealSlot;
}

const FINAL = new Set(['succeeded', 'failed', 'canceled', 'expired']);
/** 이보다 작은 JPEG 는 그대로 보낸다. 그 밖에는 올리기 전에 줄여서 업로드 시간을 아낀다. */
const SEND_AS_IS_BYTES = 400_000;
/** 이만큼 지나도 끝나지 않으면 "조금 더 걸리고 있어요"로 바꾼다 */
const SLOW_AFTER_MS = 12_000;
const KEEP_MS = 24 * 3_600_000;
const STORE_KEY = 'jjanfit:meal-draft:v1';

let session: MealSession | null = null;
/** 서버에 보낸(줄인) 사진: "다시 분석"에 쓴다 */
let images: Blob[] = [];
/** 고르거나 찍은 원본: 표 영역을 잘라 다시 올릴 때만 쓴다 */
let originals: Blob[] = [];
let poll: AbortController | null = null;
const listeners = new Set<() => void>();

export const subscribeMealSession = (fn: () => void): (() => void) => {
  listeners.add(fn);
  return () => listeners.delete(fn);
};
export const getMealSession = (): MealSession | null => session;

const storage = (): Storage | null => {
  try {
    return globalThis.sessionStorage ?? null;
  } catch {
    return null; // 저장소를 막아 둔 브라우저: 메모리에만 둔다
  }
};

interface Stored {
  at: number;
  userId: string;
  date: string;
  stage: MealSession['stage'];
  jobId: string | null;
  drafts: DraftItem[];
  openKey: string | null;
  source: MealSession['source'];
  time: string;
  slot: MealSlot;
  slotTouched: boolean;
}

function persist() {
  const store = storage();
  if (!store) return;
  try {
    const s = session;
    const jobId = s ? (s.stage === 'analyzing' ? (s.job?.id ?? null) : s.jobId) : null;
    // 이어 갈 수 있는 것만 적는다: 확인 중인 기록, 서버가 맡아 둔 분석
    if (!s || (s.stage === 'analyzing' && (!jobId || s.error))) return store.removeItem(STORE_KEY);
    const body: Stored = { at: Date.now(), userId: s.userId, date: s.date, stage: s.stage, jobId, drafts: s.drafts, openKey: s.openKey, source: s.source, time: s.time, slot: s.slot, slotTouched: s.slotTouched };
    store.setItem(STORE_KEY, JSON.stringify(body));
  } catch {
    // 가득 찼거나 막혀 있으면 메모리에만 둔다
  }
}

function set(next: MealSession | null) {
  session = next;
  persist();
  for (const fn of listeners) fn();
}
const patch = (p: Partial<MealSession>) => {
  if (session) set({ ...session, ...p });
};

function dropImages() {
  images = [];
  originals = [];
  for (const url of session?.previewUrls ?? []) URL.revokeObjectURL(url);
}

/** 사진 분석을 서버에 맡기고 끝날 때까지 묻는다. blobs 가 없으면 맡겨 둔 작업(jobId)을 이어서 묻는다 */
async function follow(blobs: Blob[] | null, jobId: string | null) {
  poll?.abort();
  const ctrl = new AbortController();
  poll = ctrl;
  const mine = () => poll === ctrl && session !== null;
  patch({ stage: 'analyzing', error: null, job: null, verifying: false, slow: false });
  const slowTimer = setTimeout(() => mine() && patch({ slow: true }), SLOW_AFTER_MS);
  // 연결이 잠깐 끊기거나 서버가 붐비는 것은 화면에 내보내지 않고 이어서 다시 묻는다 (같은 사진을 다시 보내도 같은 작업이 온다)
  const ask = (path: string, opts: { method?: string; form?: FormData } = {}) =>
    patient(() => api<{ job: AnalysisJob }>(path, { ...opts, signal: ctrl.signal }), { signal: ctrl.signal });
  try {
    let j: AnalysisJob;
    if (blobs) {
      const form = new FormData();
      blobs.forEach((blob, i) => form.append('images', blob, `meal-${i + 1}.jpg`));
      // wait: 분석이 그 안에 끝나면 결과가 이 응답에 바로 담겨 온다 (상태 조회 왕복을 줄인다)
      ({ job: j } = await ask('/meals/analyze?wait=10', { method: 'POST', form }));
    } else {
      ({ job: j } = await ask(`/meals/analyze/${jobId}?wait=10`));
    }
    if (!mine()) return;
    patch({ job: j });
    while (!FINAL.has(j.status)) {
      if (j.status === 'needs_closeup') {
        // 읽은 숫자가 갈렸다: 서버가 알려 준 표 영역만 원본에서 잘라 올린다. 자르지 못하면 사진 없이 → 서버가 그때까지의 값으로 끝낸다
        patch({ verifying: true });
        const closeup = new FormData();
        const original = originals[j.closeup?.image ?? 0];
        if (original && j.closeup) {
          const cropped = await cropFile(original, j.closeup.bbox).catch(() => null);
          if (cropped) closeup.append('image', cropped, 'label.jpg');
        }
        const id = j.id;
        // 이미 받은 뒤에 응답만 끊겼으면 409 가 온다 → 상태를 물으면 이어진다
        ({ job: j } = await ask(`/meals/analyze/${id}/closeup`, { method: 'POST', form: closeup }).catch((err: unknown) => {
          if (err instanceof ApiError && err.code === 'CLOSEUP_NOT_EXPECTED') return ask(`/meals/analyze/${id}?wait=10`);
          throw err;
        }));
      } else {
        ({ job: j } = await ask(`/meals/analyze/${j.id}?wait=10`));
      }
      if (!mine()) return;
      patch({ job: j });
    }
    if (j.status === 'succeeded' && j.result) {
      if (!j.result.is_food || j.result.items.length === 0) {
        return patch({ error: '사진에서 음식이나 영양성분표를 찾지 못했어요. 다른 사진을 쓰거나 직접 입력해 주세요.' });
      }
      const found = j.result.items.map(draftFromAnalysis);
      const [only, ...others] = found;
      dropImages(); // 분석과 확인이 끝난 사진은 더 이상 들고 있지 않는다
      // 음식이 하나면 바로 고칠 수 있게 펼쳐 두고, 여럿이면 접어서 무엇이 잡혔는지부터 보여 준다
      patch({ stage: 'review', source: 'ai', jobId: j.id, job: null, drafts: found, openKey: only && others.length === 0 ? only.key : null, previewUrls: [], verifying: false });
    } else {
      patch({ error: j.error?.message ?? '사진을 분석하지 못했어요. 직접 입력해 주세요.' });
    }
  } catch (err) {
    if ((err as Error).name === 'AbortError' || !mine()) return;
    patch({ error: errorMessage(err) });
  } finally {
    clearTimeout(slowTimer);
    if (poll === ctrl) poll = null;
  }
}

/** 끝나지 않은 분석이 있으면 서버에 취소를 보낸다 (임시 이미지를 바로 파기하게) */
function cancelJob() {
  poll?.abort();
  poll = null;
  const j = session?.stage === 'analyzing' ? session.job : null;
  if (j && !FINAL.has(j.status)) void api(`/meals/analyze/${j.id}`, { method: 'DELETE' }).catch(() => undefined);
}

const fresh = (e: MealEntry): MealSession => ({
  ...e,
  stage: 'review',
  job: null,
  jobId: null,
  verifying: false,
  slow: false,
  error: null,
  previewUrls: [],
  drafts: [],
  openKey: null,
  source: 'manual',
  slotTouched: false,
});

/** 사진 1~2장으로 새 기록을 시작한다 (2장이어도 하루 한도는 1회). 적던 기록이 있으면 버린다 */
export async function startMealAnalysis(entry: MealEntry, raws: Blob[]): Promise<void> {
  endMealSession();
  set({ ...fresh(entry), stage: 'analyzing', source: 'ai' });
  try {
    const sent = await Promise.all(raws.map((raw) => (raw.type === 'image/jpeg' && raw.size < SEND_AS_IS_BYTES ? raw : resizeFile(raw))));
    if (!session) return;
    images = sent;
    originals = raws;
    patch({ previewUrls: sent.map((blob) => URL.createObjectURL(blob)) });
    await follow(sent, null);
  } catch {
    patch({ error: '사진을 읽지 못했어요. 다른 사진을 골라 주세요.' });
  }
}

/** 같은 사진으로 다시 분석한다. 사진을 더는 들고 있지 않으면 기록을 닫는다 */
export function retryMealAnalysis(): void {
  if (images.length > 0) void follow(images, null);
  else endMealSession();
}

/** 직접 입력으로 새 기록을 시작한다 (분석에 실패한 뒤에 넘어올 때도 쓴다) */
export function startManualMeal(entry: MealEntry): void {
  endMealSession();
  const first = emptyDraft();
  set({ ...fresh(entry), drafts: [first], openKey: first.key });
}

/** 먼저 나온 결과를 바로 본다 (기다리던 요청이 곧 그 결과로 끝난다) */
export function skipMealWait(): void {
  const j = session?.job;
  if (!j) return;
  patch({ job: { ...j, skippable: false } });
  void api(`/meals/analyze/${j.id}/skip`, { method: 'POST' }).catch(() => undefined);
}

/** 적던 것을 고친다 (음식, 먹은 시각, 끼니, 펼친 음식) */
export function editMealSession(change: Partial<Pick<MealSession, 'drafts' | 'openKey' | 'time' | 'slot' | 'slotTouched'>> | ((s: MealSession) => Partial<MealSession>)): void {
  if (session) patch(typeof change === 'function' ? change(session) : change);
}

/** 기록을 닫는다: 저장했거나, 돌아가기·취소를 눌렀다. 분석 중이었으면 취소한다 */
export function endMealSession(): void {
  if (!session) return;
  cancelJob();
  dropImages();
  set(null);
}

/**
 * 그 사용자가 적던 기록을 되살린다 (화면이 열릴 때 부른다). 메모리에 있으면 그대로, 없으면 이 탭에 적어 둔 것을 읽는다.
 * 분석 중이던 것은 서버에 맡겨 둔 작업을 이어서 묻는다. 다른 사용자의 것이나 하루가 지난 것은 지운다.
 */
export function restoreMealSession(userId: string): void {
  if (session) {
    if (session.userId !== userId) discardMealSession();
    return;
  }
  const store = storage();
  let saved: Stored | null = null;
  try {
    saved = JSON.parse(store?.getItem(STORE_KEY) ?? 'null') as Stored | null;
  } catch {
    saved = null;
  }
  const usable = saved && saved.userId === userId && Date.now() - saved.at < KEEP_MS && Array.isArray(saved.drafts) && (saved.stage === 'review' ? saved.drafts.length > 0 : !!saved.jobId);
  if (!saved || !usable) {
    try {
      store?.removeItem(STORE_KEY);
    } catch {
      // 지우지 못해도 다음에 덮어쓴다
    }
    return;
  }
  const { at: _at, ...rest } = saved;
  session = { ...fresh(rest), ...rest };
  if (saved.stage === 'analyzing') void follow(null, saved.jobId);
}

/** 로그아웃: 적던 것을 메모리와 이 탭에서 모두 지운다 (서버에는 묻지 않는다) */
export function discardMealSession(): void {
  poll?.abort();
  poll = null;
  dropImages();
  session = null;
  try {
    storage()?.removeItem(STORE_KEY);
  } catch {
    // 저장소가 막혀 있으면 지울 것도 없다
  }
  for (const fn of listeners) fn();
}
