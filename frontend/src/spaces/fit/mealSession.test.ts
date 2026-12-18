import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { AnalysisJob, AnalyzedItem } from '../../api/types';

// 서버 요청과 사진 줄이기는 가짜로 바꾼다
const calls: Array<{ path: string; method: string; form: FormData | null }> = [];
let answer: (path: string, method: string) => unknown = () => ({});
vi.mock('../../api/client', () => {
  class ApiError extends Error {
    constructor(
      readonly status: number,
      readonly code: string,
      message: string,
    ) {
      super(message);
    }
  }
  return {
    ApiError,
    errorMessage: (err: unknown) => (err instanceof ApiError ? err.message : '문제가 생겼어요. 잠시 후 다시 시도해 주세요.'),
    api: vi.fn(async (path: string, opts: { method?: string; form?: FormData } = {}) => {
      calls.push({ path, method: opts.method ?? 'GET', form: opts.form ?? null });
      const r = answer(path, opts.method ?? 'GET');
      if (r instanceof Error) throw r;
      return r;
    }),
  };
});
vi.mock('../../lib/image', () => ({
  resizeFile: vi.fn(async (b: Blob) => new Blob([`small:${b.size}`], { type: 'image/jpeg' })),
  cropFile: vi.fn(async () => new Blob(['crop'], { type: 'image/jpeg' })),
}));

class MemoryStorage {
  private readonly map = new Map<string, string>();
  getItem = (k: string) => this.map.get(k) ?? null;
  setItem = (k: string, v: string) => void this.map.set(k, v);
  removeItem = (k: string) => void this.map.delete(k);
  get raw() {
    return [...this.map.values()].join('');
  }
}
let storage: MemoryStorage;
const KEY = 'jjanfit:meal-draft:v1';

const ITEM: AnalyzedItem = {
  name: '김밥',
  category: '분식',
  amount_unit: 'g',
  estimated_grams: 230,
  grams_confidence: 'medium',
  per_100g: { carbs: 20, protein: 4.8, fat: 4.6, kcal: 140 },
  serving: null,
  macros_estimated: false,
  note: null,
  from_label: false,
  label: null,
  nutrition: { carbs_g: 46, protein_g: 11, fat_g: 10.6, kcal: 322 },
};
const job = (status: AnalysisJob['status'], over: Partial<AnalysisJob> = {}): { job: AnalysisJob } => ({
  job: { id: 'job-1', status, queue_position: null, result: status === 'succeeded' ? { is_food: true, items: [ITEM], model: 'm' } : null, closeup: null, error: null, ...over },
});
const ENTRY = { userId: 'u1', date: '2026-12-18', time: '12:30', slot: 'lunch' as const };
const photo = () => new Blob(['x'.repeat(10)], { type: 'image/png' });
/** 페이지를 새로 연 것처럼: 모듈의 메모리는 비고, 이 탭의 저장소는 그대로다 */
const load = async () => {
  vi.resetModules();
  return import('./mealSession');
};
const settle = () => new Promise((r) => setTimeout(r, 0));

beforeEach(() => {
  calls.length = 0;
  answer = () => ({});
  storage = new MemoryStorage();
  vi.stubGlobal('sessionStorage', storage);
});

describe('적고 있는 식사 기록', () => {
  it('사진을 맡기고 끝날 때까지 묻는다. 끝나면 확인할 음식이 들어와 있고, 사진은 버린다', async () => {
    const m = await load();
    const seen: Array<string | undefined> = [];
    m.subscribeMealSession(() => seen.push(m.getMealSession()?.stage));
    let n = 0;
    answer = (_p, method) => (method === 'POST' ? job('processing') : n++ === 0 ? job('processing') : job('succeeded'));
    await m.startMealAnalysis(ENTRY, [photo()]);
    expect(calls.map((c) => `${c.method} ${c.path}`)).toEqual(['POST /meals/analyze?wait=10', 'GET /meals/analyze/job-1?wait=10', 'GET /meals/analyze/job-1?wait=10']);
    expect(calls[0]!.form!.getAll('images')).toHaveLength(1);
    const s = m.getMealSession()!;
    expect(s).toMatchObject({ stage: 'review', source: 'ai', jobId: 'job-1', job: null, previewUrls: [], date: '2026-12-18', time: '12:30', slot: 'lunch' });
    expect(s.drafts).toHaveLength(1);
    expect(s.drafts[0]).toMatchObject({ name: '김밥', grams: '230' });
    expect(s.openKey).toBe(s.drafts[0]!.key); // 음식이 하나면 펼쳐 둔다
    expect(seen).toContain('analyzing');
    // 다시 분석할 사진이 없다 → 기록을 닫는다
    m.retryMealAnalysis();
    expect(m.getMealSession()).toBeNull();
  });

  it('화면을 떠났다가 와도(메모리) 그대로이고, 취소는 닫을 때만 보낸다', async () => {
    const m = await load();
    let finish: (v: unknown) => void = () => {};
    answer = (_p, method) => (method === 'POST' ? job('processing') : method === 'DELETE' ? {} : new Promise((r) => (finish = r)));
    void m.startMealAnalysis(ENTRY, [photo()]);
    await settle();
    await settle();
    // 화면이 다시 열릴 때 부른다: 메모리에 있으면 그대로다
    m.restoreMealSession('u1');
    expect(m.getMealSession()).toMatchObject({ stage: 'analyzing', job: { id: 'job-1', status: 'processing' } });
    expect(calls.some((c) => c.method === 'DELETE')).toBe(false);
    expect(m.getMealSession()!.previewUrls).toHaveLength(1);
    m.endMealSession();
    expect(calls.at(-1)).toMatchObject({ method: 'DELETE', path: '/meals/analyze/job-1' });
    expect(m.getMealSession()).toBeNull();
    expect(storage.getItem(KEY)).toBeNull();
    // 취소한 뒤에 늦게 온 답은 쓰지 않는다
    finish(job('succeeded'));
    await settle();
    expect(m.getMealSession()).toBeNull();
  });

  it('페이지가 새로 열려도 확인하던 음식과 고친 값이 그대로다. 사진은 적어 두지 않는다', async () => {
    let m = await load();
    answer = () => job('succeeded');
    await m.startMealAnalysis(ENTRY, [photo()]);
    m.editMealSession((s) => ({ drafts: s.drafts.map((d) => ({ ...d, name: '참치김밥', grams: '250' })), time: '13:05', slot: 'snack', slotTouched: true }));
    expect(storage.raw).not.toMatch(/blob:|data:image|base64/);
    expect(JSON.parse(storage.getItem(KEY)!)).toMatchObject({ userId: 'u1', stage: 'review', jobId: 'job-1' });

    m = await load();
    expect(m.getMealSession()).toBeNull();
    calls.length = 0;
    m.restoreMealSession('u1');
    expect(m.getMealSession()).toMatchObject({ stage: 'review', source: 'ai', jobId: 'job-1', time: '13:05', slot: 'snack', slotTouched: true, previewUrls: [], error: null });
    expect(m.getMealSession()!.drafts[0]).toMatchObject({ name: '참치김밥', grams: '250' });
    expect(calls).toEqual([]); // 끝난 분석은 다시 묻지 않는다
  });

  it('분석 중에 페이지가 새로 열리면 맡겨 둔 작업을 이어서 묻는다. 확대할 원본이 없으면 사진 없이 답한다', async () => {
    let m = await load();
    answer = (_p, method) => (method === 'POST' ? job('processing') : new Promise(() => {}));
    void m.startMealAnalysis(ENTRY, [photo()]);
    await settle();
    await settle();
    expect(JSON.parse(storage.getItem(KEY)!)).toMatchObject({ stage: 'analyzing', jobId: 'job-1' });

    m = await load();
    calls.length = 0;
    let n = 0;
    answer = (path) => (path.endsWith('/closeup') ? job('succeeded') : n++ === 0 ? job('needs_closeup', { closeup: { image: 0, bbox: [0.1, 0.1, 0.5, 0.5] } }) : job('succeeded'));
    m.restoreMealSession('u1');
    expect(m.getMealSession()).toMatchObject({ stage: 'analyzing', jobId: 'job-1' });
    await settle();
    await settle();
    await settle();
    expect(calls.map((c) => `${c.method} ${c.path}`)).toEqual(['GET /meals/analyze/job-1?wait=10', 'POST /meals/analyze/job-1/closeup']);
    expect(calls[1]!.form!.getAll('image')).toHaveLength(0);
    expect(m.getMealSession()).toMatchObject({ stage: 'review', jobId: 'job-1' });
  });

  it('확대할 원본을 들고 있으면 표 영역을 잘라 올린다', async () => {
    const m = await load();
    answer = (path, method) => (path.endsWith('/closeup') ? job('succeeded') : method === 'POST' ? job('needs_closeup', { closeup: { image: 0, bbox: [0.1, 0.1, 0.5, 0.5] } }) : job('succeeded'));
    await m.startMealAnalysis(ENTRY, [photo()]);
    expect(calls.map((c) => c.path)).toEqual(['/meals/analyze?wait=10', '/meals/analyze/job-1/closeup']);
    expect(calls[1]!.form!.getAll('image')).toHaveLength(1);
  });

  it('실패하면 그 자리에 이유를 보여 주고, 같은 사진으로 다시 분석할 수 있다. 실패한 것은 적어 두지 않는다', async () => {
    const m = await load();
    answer = () => job('failed', { error: { code: 'AI_BUSY', message: '지금은 분석할 수 없어요.', manual_entry_suggested: true } });
    await m.startMealAnalysis(ENTRY, [photo()]);
    expect(m.getMealSession()).toMatchObject({ stage: 'analyzing', error: '지금은 분석할 수 없어요.' });
    expect(storage.getItem(KEY)).toBeNull();
    answer = () => job('succeeded');
    m.retryMealAnalysis();
    await settle();
    await settle();
    expect(m.getMealSession()).toMatchObject({ stage: 'review', error: null });
    // 음식이 없는 사진
    answer = () => job('succeeded', { result: { is_food: false, items: [], model: 'm' } });
    await m.startMealAnalysis(ENTRY, [photo()]);
    expect(m.getMealSession()!.error).toContain('찾지 못했어요');
  });

  it('직접 입력도 적어 둔다. 새 기록을 시작하면 적던 것은 버린다', async () => {
    let m = await load();
    m.startManualMeal(ENTRY);
    m.editMealSession((s) => ({ drafts: s.drafts.map((d) => ({ ...d, name: '고구마' })) }));
    m = await load();
    m.restoreMealSession('u1');
    expect(m.getMealSession()).toMatchObject({ stage: 'review', source: 'manual', jobId: null });
    expect(m.getMealSession()!.drafts[0]!.name).toBe('고구마');
    m.startManualMeal({ ...ENTRY, date: '2026-12-17' });
    expect(m.getMealSession()).toMatchObject({ date: '2026-12-17' });
    expect(m.getMealSession()!.drafts[0]!.name).toBe('');
  });

  it('다른 사용자의 것, 하루가 지난 것은 되살리지 않고 지운다. 로그아웃하면 모두 지운다', async () => {
    let m = await load();
    m.startManualMeal(ENTRY);
    m = await load();
    m.restoreMealSession('u2');
    expect(m.getMealSession()).toBeNull();
    expect(storage.getItem(KEY)).toBeNull();

    m.startManualMeal(ENTRY);
    const old = JSON.parse(storage.getItem(KEY)!);
    storage.setItem(KEY, JSON.stringify({ ...old, at: Date.now() - 25 * 3_600_000 }));
    m = await load();
    m.restoreMealSession('u1');
    expect(m.getMealSession()).toBeNull();

    m.startManualMeal(ENTRY);
    // 메모리에 다른 사용자의 것이 있으면 버린다
    m.restoreMealSession('u2');
    expect(m.getMealSession()).toBeNull();
    m.startManualMeal(ENTRY);
    m.discardMealSession();
    expect(m.getMealSession()).toBeNull();
    expect(storage.getItem(KEY)).toBeNull();
    storage.setItem(KEY, '{깨진 글');
    m = await load();
    m.restoreMealSession('u1');
    expect(m.getMealSession()).toBeNull();
  });

  it('저장소를 쓸 수 없는 브라우저에서도 메모리로 동작한다', async () => {
    vi.stubGlobal('sessionStorage', { getItem: () => null, setItem: () => { throw new Error('full'); }, removeItem: () => { throw new Error('denied'); } });
    const m = await load();
    m.startManualMeal(ENTRY);
    m.editMealSession({ time: '09:00' });
    expect(m.getMealSession()).toMatchObject({ time: '09:00' });
    m.endMealSession();
    expect(m.getMealSession()).toBeNull();
  });
});
