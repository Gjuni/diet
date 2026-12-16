import { beforeEach, describe, expect, it, vi } from 'vitest';
import { __resetGeminiStateForTests, generateJson, GeminiError, type GeminiRequest } from '../src/services/gemini.js';
import { GeminiKeyPool } from '../src/services/geminiKeyPool.js';
import { answerChunks, errorResponse, keyOf, rateLimit, sleep, sse } from './helpers/fakeGemini.js';

const KEYS = ['key-AAA', 'key-BBB', 'key-CCC'];
const ANSWER = { is_food: true, items: [] };
const REQ: GeminiRequest = {
  kind: 'analyze',
  systemPrompt: '시스템 프롬프트',
  parts: [{ text: '분석해 주세요' }, { inlineData: { mimeType: 'image/jpeg', data: 'AAAA' } }],
  responseSchema: { type: 'OBJECT' },
};
// 테스트용으로 짧게
const tuning = { stallTimeoutMs: 150, hedgeAfterMs: 0, minAttemptMs: 10, acquireWaitMs: 200 };

beforeEach(() => __resetGeminiStateForTests());

type Handler = (key: string, init: RequestInit, n: number) => Response | Promise<Response>;
function fakeFetch(handler: Handler) {
  let n = 0;
  return vi.fn(async (_url: string, init: RequestInit) => handler(keyOf(init), init, n++));
}

describe('스트리밍(SSE) 수신', () => {
  it('바이트 중간에서 잘린 이벤트도 이어 붙이고, 추론 요약은 답변에서 뺀다', async () => {
    const pool = new GeminiKeyPool(KEYS);
    const fetchImpl = fakeFetch((_k, init) => sse(answerChunks(ANSWER), init.signal, { splitBytes: true }));
    const r = await generateJson(REQ, { pool, fetchImpl, tuning });
    expect(JSON.parse(r.text)).toEqual(ANSWER);
    expect(r).toMatchObject({ tokensIn: 2500, tokensOut: 420, attempts: 1, hedged: false });

    const [url, init] = fetchImpl.mock.calls[0]!;
    expect(url).toMatch(/models\/gemini-3\.8-flash:streamGenerateContent\?alt=sse$/);
    const body = JSON.parse(init.body as string);
    expect(body.generationConfig.thinkingConfig).toEqual({ thinkingLevel: 'MEDIUM', includeThoughts: true });
    expect(body.generationConfig.responseMimeType).toBe('application/json');
  });
});

describe('failover: 다른 키로 즉시 재요청', () => {
  it('분당 한도 429 → 다음 키로 성공, 429 키는 쿨다운', async () => {
    const pool = new GeminiKeyPool(KEYS);
    const fetchImpl = fakeFetch((key, init) => (key === 'key-AAA' ? rateLimit('minute', '30s') : sse(answerChunks(ANSWER), init.signal)));
    const r = await generateJson(REQ, { pool, fetchImpl, tuning });
    expect(r.attempts).toBe(2);
    expect(fetchImpl.mock.calls.map(([, i]) => keyOf(i))).toEqual(['key-AAA', 'key-BBB']);
    expect(pool.status()[0]!.state).toBe('cooldown');
  });

  it('일일 한도 429 → 그 키는 오늘 다시 쓰지 않는다', async () => {
    const pool = new GeminiKeyPool(KEYS);
    const fetchImpl = fakeFetch((key, init) => (key === 'key-AAA' ? rateLimit('day') : sse(answerChunks(ANSWER), init.signal)));
    await generateJson(REQ, { pool, fetchImpl, tuning });
    for (let i = 0; i < 4; i++) await generateJson(REQ, { pool, fetchImpl, tuning });
    expect(fetchImpl.mock.calls.filter(([, i]) => keyOf(i) === 'key-AAA')).toHaveLength(1);
    expect(pool.status()[0]!.state).toBe('exhausted');
  });

  it('추론 중 정체(데이터가 끊김) → stall 감지 후 다른 키로', async () => {
    const pool = new GeminiKeyPool(KEYS);
    let firstSignal: AbortSignal | null = null;
    const fetchImpl = fakeFetch((key, init) => {
      if (key === 'key-AAA') {
        firstSignal = init.signal ?? null;
        return sse(answerChunks(ANSWER), init.signal, { hangAfter: 0 }); // thought 1개 보내고 멈춤
      }
      return sse(answerChunks(ANSWER), init.signal);
    });
    const t0 = Date.now();
    const r = await generateJson(REQ, { pool, fetchImpl, tuning });
    expect(r.keyId).toBe(pool.status()[1]!.keyId);
    expect(Date.now() - t0).toBeGreaterThanOrEqual(140);
    expect(firstSignal!.aborted).toBe(true);
  });

  it('답변 도중 스트림이 끊김(finishReason 없음) → 다른 키로 처음부터', async () => {
    const pool = new GeminiKeyPool(KEYS);
    const fetchImpl = fakeFetch((key, init) =>
      sse(answerChunks(ANSWER), init.signal, key === 'key-AAA' ? { cutAfter: 1 } : {}),
    );
    const r = await generateJson(REQ, { pool, fetchImpl, tuning });
    expect(JSON.parse(r.text)).toEqual(ANSWER);
    expect(r.attempts).toBe(2);
  });

  it('MAX_TOKENS 잘림 → 다음 시도는 thinking LOW + 출력 한도 2배', async () => {
    const pool = new GeminiKeyPool(KEYS);
    const fetchImpl = fakeFetch((_k, init, n) =>
      n === 0 ? sse(answerChunks(ANSWER, { finishReason: 'MAX_TOKENS' }), init.signal) : sse(answerChunks(ANSWER), init.signal),
    );
    await generateJson(REQ, { pool, fetchImpl, tuning: { ...tuning, maxOutputTokens: 4096 } });
    const second = JSON.parse(fetchImpl.mock.calls[1]![1].body as string);
    expect(second.generationConfig.thinkingConfig.thinkingLevel).toBe('LOW');
    expect(second.generationConfig.maxOutputTokens).toBe(8192);
  });

  it('잘못된 키(400 API_KEY_INVALID) → 비활성화 후 다른 키로', async () => {
    const pool = new GeminiKeyPool(KEYS);
    const fetchImpl = fakeFetch((key, init) =>
      key === 'key-AAA'
        ? errorResponse(400, { message: 'API key not valid.', details: [{ reason: 'API_KEY_INVALID' }] })
        : sse(answerChunks(ANSWER), init.signal),
    );
    await generateJson(REQ, { pool, fetchImpl, tuning });
    expect(pool.status()[0]!.state).toBe('disabled');
  });

  it('5xx(과부하) → 다른 키로', async () => {
    const pool = new GeminiKeyPool(KEYS);
    const fetchImpl = fakeFetch((key, init) =>
      key === 'key-AAA' ? errorResponse(503, { message: 'overloaded' }) : sse(answerChunks(ANSWER), init.signal),
    );
    expect((await generateJson(REQ, { pool, fetchImpl, tuning })).attempts).toBe(2);
  });
});

describe('failover 하지 않는 경우', () => {
  it('안전 차단(SAFETY)은 다른 키로 보내도 같으므로 즉시 실패', async () => {
    const pool = new GeminiKeyPool(KEYS);
    const fetchImpl = fakeFetch((_k, init) => sse(answerChunks(ANSWER, { finishReason: 'SAFETY' }), init.signal));
    const err = await generateJson(REQ, { pool, fetchImpl, tuning }).catch((e: GeminiError) => e);
    expect(err).toBeInstanceOf(GeminiError);
    expect((err as GeminiError).code).toBe('blocked');
    expect(fetchImpl).toHaveBeenCalledTimes(1);
  });

  it('모든 키가 일일 소진 → quota_exhausted (시도 횟수 포함)', async () => {
    const pool = new GeminiKeyPool(KEYS);
    const fetchImpl = fakeFetch(() => rateLimit('day'));
    const err = (await generateJson(REQ, { pool, fetchImpl, tuning }).catch((e) => e)) as GeminiError;
    expect(err.code).toBe('quota_exhausted');
    expect(err.attempts).toBe(3);
    const again = (await generateJson(REQ, { pool, fetchImpl, tuning }).catch((e) => e)) as GeminiError;
    expect(again.code).toBe('quota_exhausted');
    expect(again.attempts).toBe(0); // 쿼터를 더 쓰지 않음
  });

  it('전체 제한 시간(deadline) 초과 → timeout', async () => {
    const pool = new GeminiKeyPool(KEYS);
    const fetchImpl = fakeFetch((_k, init) => sse(answerChunks(ANSWER), init.signal, { firstDelayMs: 5_000 }));
    const err = (await generateJson({ ...REQ, deadlineMs: 300 }, { pool, fetchImpl, tuning: { ...tuning, stallTimeoutMs: 10_000 } }).catch(
      (e) => e,
    )) as GeminiError;
    expect(err.code).toBe('timeout');
  });

  it('호출자가 취소하면 진행 중인 요청도 끊는다', async () => {
    const pool = new GeminiKeyPool(KEYS);
    let sig: AbortSignal | null = null;
    const fetchImpl = fakeFetch((_k, init) => {
      sig = init.signal ?? null;
      return sse(answerChunks(ANSWER), init.signal, { firstDelayMs: 5_000 });
    });
    const ctrl = new AbortController();
    setTimeout(() => ctrl.abort(), 50);
    const err = (await generateJson(REQ, { pool, fetchImpl, tuning: { ...tuning, stallTimeoutMs: 10_000 }, signal: ctrl.signal }).catch(
      (e) => e,
    )) as GeminiError;
    expect(err.code).toBe('aborted');
    expect(sig!.aborted).toBe(true);
  });
});

describe('hedging: 첫 응답이 늦으면 다른 키로 병렬 요청', () => {
  it('느린 키 대신 먼저 끝난 키의 답을 쓰고, 느린 요청은 취소한다', async () => {
    const pool = new GeminiKeyPool(KEYS);
    let slowSignal: AbortSignal | null = null;
    const fetchImpl = fakeFetch((key, init) => {
      if (key === 'key-AAA') {
        slowSignal = init.signal ?? null;
        return sse(answerChunks(ANSWER), init.signal, { firstDelayMs: 2_000 });
      }
      return sse(answerChunks(ANSWER), init.signal);
    });
    const t0 = Date.now();
    const r = await generateJson(REQ, { pool, fetchImpl, tuning: { ...tuning, stallTimeoutMs: 10_000, hedgeAfterMs: 80 } });
    expect(Date.now() - t0).toBeLessThan(1_000);
    expect(r).toMatchObject({ hedged: true, attempts: 2, keyId: pool.status()[1]!.keyId });
    await sleep(10);
    expect(slowSignal!.aborted).toBe(true);
    expect(pool.status()[0]!.inFlight).toBe(0); // 취소된 요청도 반납됨
  });

  it('첫 데이터(추론 요약)가 이미 오고 있으면 hedging 하지 않는다', async () => {
    const pool = new GeminiKeyPool(KEYS);
    const fetchImpl = fakeFetch((_k, init) => sse(answerChunks(ANSWER), init.signal, { delayMs: 120 }));
    const r = await generateJson(REQ, { pool, fetchImpl, tuning: { ...tuning, stallTimeoutMs: 10_000, hedgeAfterMs: 60 } });
    expect(r.attempts).toBe(1);
  });

  it('배치 요청은 hedging 하지 않는다 (쿼터 절약)', async () => {
    const pool = new GeminiKeyPool(KEYS);
    const fetchImpl = fakeFetch((_k, init) => sse(answerChunks(ANSWER), init.signal, { firstDelayMs: 200 }));
    const r = await generateJson(
      { ...REQ, priority: 'batch' },
      { pool, fetchImpl, tuning: { ...tuning, stallTimeoutMs: 10_000, hedgeAfterMs: 20 } },
    );
    expect(r).toMatchObject({ attempts: 1, hedged: false });
  });
});

describe('대체 모델: 모델이 붐비면(503) 다른 모델로 보낸다', () => {
  const modelOf = (url: string) => /models\/([^:]+):/.exec(url)![1]!;
  const routes = () => ({ pool: new GeminiKeyPool(KEYS), fallbacks: [{ model: 'lite-b', pool: new GeminiKeyPool(KEYS) }, { model: 'flash-c', pool: new GeminiKeyPool(KEYS) }] });
  const fast = { ...tuning, overloadBackoffMs: 20 };
  /** 모델 이름으로 답을 정하는 가짜 서버 */
  const server = (answer: (model: string, n: number, init: RequestInit) => Response | Promise<Response>) => {
    const asked: string[] = [];
    const fetchImpl = async (url: string, init: RequestInit) => {
      const m = modelOf(url);
      asked.push(m);
      return answer(m, asked.length, init);
    };
    return { asked, fetchImpl };
  };
  const busy = () => errorResponse(503, { message: 'This model is currently experiencing high demand.' });

  it('기본 모델이 503 이면 바로 다음 모델로 보내 성공한다. 어느 모델의 답인지 남는다', async () => {
    const r = routes();
    const s = server((m, _n, init) => (m === 'lite-b' ? sse(answerChunks(ANSWER), init.signal) : busy()));
    const out = await generateJson(REQ, { ...r, fetchImpl: s.fetchImpl, tuning: fast });
    expect(out).toMatchObject({ model: 'lite-b', attempts: 2 });
    // 503 은 키의 잘못이 아니다 → 키를 막지 않는다
    expect(r.pool.status().every((k) => k.state === 'ok')).toBe(true);
    // 방금 붐볐던 모델은 잠시 뒤로 미룬다 → 다음 요청은 처음부터 다른 모델로
    const again = await generateJson(REQ, { ...r, fetchImpl: s.fetchImpl, tuning: fast });
    expect(again).toMatchObject({ model: 'lite-b', attempts: 1 });
  });

  it('모든 모델이 붐벼도 조금씩 쉬어 가며 다시 보내, 풀리면 성공한다 (전에는 키를 다 쓰면 실패했다)', async () => {
    const s = server((_m, n, init) => (n >= 7 ? sse(answerChunks(ANSWER), init.signal) : busy()));
    const out = await generateJson(REQ, { ...routes(), fetchImpl: s.fetchImpl, tuning: fast });
    expect(out.attempts).toBe(7);
    expect(new Set(s.asked.slice(0, 3)).size).toBe(3); // 세 모델을 한 번씩 먼저
  });

  it('기본 모델이 느리면 다른 모델에 예비 요청을 보내고, 먼저 온 답을 쓴다', async () => {
    const s = server((m, _n, init) => sse(answerChunks(ANSWER), init.signal, m === 'lite-b' ? {} : { firstDelayMs: 3_000 }));
    const t0 = Date.now();
    const out = await generateJson(REQ, { ...routes(), fetchImpl: s.fetchImpl, tuning: { ...fast, stallTimeoutMs: 10_000, hedgeAfterMs: 60 } });
    expect(out).toMatchObject({ model: 'lite-b', hedged: true });
    expect(Date.now() - t0).toBeLessThan(1_500);
  });

  it('없어진 모델(404)·하루 한도를 다 쓴 모델은 건너뛴다. 기본 모델의 한도가 끝나도 대체 모델로 된다', async () => {
    const s = server((m, _n, init) => (m === 'lite-b' ? errorResponse(404, { message: 'no longer available' }) : m === 'flash-c' ? sse(answerChunks(ANSWER), init.signal) : rateLimit('day')));
    const out = await generateJson(REQ, { ...routes(), fetchImpl: s.fetchImpl, tuning: fast });
    expect(out.model).toBe('flash-c');
    const before = s.asked.length;
    await generateJson(REQ, { ...routes(), fetchImpl: s.fetchImpl, tuning: fast });
    expect(s.asked.slice(before)).not.toContain('lite-b'); // 없어진 모델은 한동안 부르지 않는다
  });

  it('avoidModel: 방금 쓸 수 없는 답을 준 모델 말고 다른 모델에게 먼저 묻는다', async () => {
    const s = server((_m, _n, init) => sse(answerChunks(ANSWER), init.signal));
    const first = await generateJson(REQ, { ...routes(), fetchImpl: s.fetchImpl, tuning: fast });
    const second = await generateJson({ ...REQ, avoidModel: first.model }, { ...routes(), fetchImpl: s.fetchImpl, tuning: fast });
    expect(second.model).toBe('lite-b');
  });

  it('제한 시간까지 모든 모델이 붐비면 그때 실패한다', async () => {
    const s = server(() => busy());
    const err = (await generateJson({ ...REQ, deadlineMs: 400 }, { ...routes(), fetchImpl: s.fetchImpl, tuning: fast }).catch((e) => e)) as GeminiError;
    expect(err.code).toBe('upstream_error');
    expect(err.attempts).toBeGreaterThan(3);
  });
});

describe('사진 전용 모델: 하루 한도가 적은 모델을 사진에만 먼저 쓴다', () => {
  const modelOf = (url: string) => /models\/([^:]+):/.exec(url)![1]!;
  const daily = () =>
    errorResponse(429, {
      message: 'quota', status: 'RESOURCE_EXHAUSTED',
      details: [{ '@type': 'type.googleapis.com/google.rpc.QuotaFailure', violations: [{ quotaId: 'GenerateRequestsPerDayPerProjectPerModel-FreeTier' }] }],
    });
  const setup = (answer: (model: string, init: RequestInit) => Response | Promise<Response>, over: Partial<typeof tuning> & { preferFirstMs?: number; retryFirstRoomMs?: number } = {}) => {
    const asked: string[] = [];
    const deps = {
      pool: new GeminiKeyPool(KEYS), photoRoutes: [{ model: 'photo-a', pool: new GeminiKeyPool(KEYS) }], tuning: { ...tuning, ...over },
      fetchImpl: async (url: string, init: RequestInit) => {
        asked.push(modelOf(url));
        return answer(modelOf(url), init);
      },
    };
    return { asked, deps };
  };
  const good = (init: RequestInit) => sse(answerChunks({ ok: true }), init.signal);

  it('사진을 보는 요청만 사진 전용 모델로 간다. 글자만 보내는 요청은 그 한도를 쓰지 않는다', async () => {
    const { asked, deps } = setup((_m, init) => good(init));
    expect((await generateJson({ ...REQ, photo: true }, deps)).model).toBe('photo-a');
    await generateJson(REQ, deps);
    expect(asked[0]).toBe('photo-a');
    expect(asked[1]).not.toBe('photo-a');
    expect(asked).toHaveLength(2);
  });

  it('하루 한도가 찼으면 바로 기본 모델이 이어받고, 다 찬 뒤에는 묻지도 않는다', async () => {
    const { asked, deps } = setup((m, init) => (m === 'photo-a' ? daily() : good(init)));
    for (let i = 0; i < KEYS.length; i++) expect((await generateJson({ ...REQ, photo: true }, deps)).model).not.toBe('photo-a');
    expect(asked.filter((m) => m === 'photo-a')).toHaveLength(KEYS.length); // 키마다 한 번씩만 거절당한다
    asked.length = 0;
    await generateJson({ ...REQ, photo: true }, deps);
    expect(asked).toHaveLength(1);
    expect(asked[0]).not.toBe('photo-a');
  });

  it('사진 전용 모델이 답하지 않으면 정해 둔 시간 뒤 기본 모델에도 함께 묻고, 끝내 답이 없으면 그 답을 쓴다', async () => {
    const { asked, deps } = setup((m, init) => (m === 'photo-a' ? new Promise<Response>((_r, reject) => init.signal!.addEventListener('abort', () => reject(new DOMException('aborted', 'AbortError')))) : good(init)), { hedgeAfterMs: 30, preferFirstMs: 120 });
    const r = await generateJson({ ...REQ, photo: true }, deps);
    expect(r.model).not.toBe('photo-a');
    expect(asked).toHaveLength(2);
  });

  describe('예비 답을 들고 사진 전용 모델을 기다린다 (preferFirstMs)', () => {
    const later = (ms: number, init: RequestInit) => sse(answerChunks({ ok: true }), init.signal, { firstDelayMs: ms });
    const ask = (d: ReturnType<typeof setup>['deps']) => generateJson({ ...REQ, photo: true }, d);
    const wait = { hedgeAfterMs: 20, stallTimeoutMs: 5_000, preferFirstMs: 400 };
    it('기본 모델이 먼저 답해도, 정해 둔 시간 안에 오면 사진 전용 모델의 답을 쓴다', async () => {
      const { asked, deps } = setup((m, init) => (m === 'photo-a' ? later(150, init) : good(init)), wait);
      expect((await ask(deps)).model).toBe('photo-a');
      expect(asked).toHaveLength(2);
    });
    it('그 시간이 지나면 들고 있던 답을 바로 쓴다', async () => {
      const { asked, deps } = setup((m, init) => (m === 'photo-a' ? later(4_000, init) : good(init)), wait);
      const t0 = Date.now();
      expect((await ask(deps)).model).not.toBe('photo-a');
      expect(Date.now() - t0).toBeLessThan(1_500);
      expect(asked).toHaveLength(2);
    });
    it('혼잡(503)하면 예비 답을 준비시키면서 다른 키로 다시 물어, 그 시간 안에 오면 그 답을 쓴다', async () => {
      let n = 0;
      const { asked, deps } = setup((m, init) => (m !== 'photo-a' ? good(init) : ++n < 3 ? errorResponse(503, { message: 'busy', status: 'UNAVAILABLE' }) : later(60, init)), { ...wait, preferFirstMs: 2_000, retryFirstRoomMs: 500 });
      expect((await ask(deps)).model).toBe('photo-a');
      expect(asked.filter((m) => m === 'photo-a')).toHaveLength(3);
      // 방금 붐볐어도 다음 사진은 다시 사진 전용 모델부터
      asked.length = 0;
      await ask(deps);
      expect(asked[0]).toBe('photo-a');
    });
    it('예비 답이 준비되면 알리고, 재촉하면(hurry) 더 기다리지 않고 그 답을 쓴다', async () => {
      const { asked, deps } = setup((m, init) => (m === 'photo-a' ? later(4_000, init) : good(init)), { ...wait, preferFirstMs: 3_000 });
      const hurry = new AbortController();
      let told = 0;
      const t0 = Date.now();
      const r = await generateJson({ ...REQ, photo: true }, { ...deps, hurry: hurry.signal, onSpare: () => { told += 1; setTimeout(() => hurry.abort(), 50); } });
      expect(r.model).not.toBe('photo-a');
      expect(told).toBe(1);
      expect(Date.now() - t0).toBeLessThan(1_000);
      expect(asked).toHaveLength(2);
    });
    it('남은 시간이 짧으면 다시 묻지 않고 들고 있던 답으로 끝낸다', async () => {
      const { asked, deps } = setup(async (m, init) => {
        if (m !== 'photo-a') return good(init);
        await new Promise((r) => setTimeout(r, 120));
        return errorResponse(503, { message: 'busy', status: 'UNAVAILABLE' });
      }, { ...wait, preferFirstMs: 3_000 });
      const t0 = Date.now();
      expect((await ask(deps)).model).not.toBe('photo-a');
      expect(Date.now() - t0).toBeLessThan(1_000);
      expect(asked).toHaveLength(2);
    });
  });
});
