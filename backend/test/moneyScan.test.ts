import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { pool, query } from '../src/db.js';
import { clock } from '../src/lib/time.js';
import { GeminiError } from '../src/services/gemini.js';
import { GeminiKeyPool } from '../src/services/geminiKeyPool.js';
import { __setMoneyScansForTests, isSameRecord, memoOf, MoneyScanService, readWithModels } from '../src/services/moneyScans.js';
import { agreement, balanceChain, isLegible, mergeScans, pairRows, parseWon, receiptEvidence, resolveDate, resolveTime, similar, type RawRow, type RawScan } from '../src/services/moneyScanMath.js';
import { startTestApp, type TestUser } from './helpers/testApp.js';
import { createTestDb, type TestDb } from './helpers/testDb.js';

const TODAY = '2026-12-16';
const row = (over: Partial<RawRow> = {}): RawRow => ({
  type: 'expense', title: '가게', amount_text: '1,000원', clear: true, balance_text: null, canceled: false, goods: [], goods_count: null,
  year: null, month: 12, day: 15, day_word: null, time: '12:00', category: null, box: [100, 700, 130, 950], ...over,
});
const scan = (kind: RawScan['kind'], rows: RawRow[], figures: RawScan['figures'] = []): RawScan => ({ kind, rows, figures });

describe('적힌 글자 → 원 (parseWon)', () => {
  it.each([
    ['12,500원', 12500], ['₩12,500', 12500], ['12500', 12500], ['-38,900원', -38900], ['−38,900', -38900], ['+35,000', 35000], ['(4,000)', -4000], ['4,000-', -4000],
    ['2,750,000 원', 2750000], ['12.500', 12500], ['１２，５００원', 12500], ['57,000원정', 57000], ['0원', 0],
    ['50만원', 500000], ['7만 8천원', 78000], ['4만5천', 45000], ['30만', 300000], ['3.5만', 35000], ['1만2,500원', 12500], ['1억 2,000만원', 120000000], ['8천원', 8000], ['8천5백원', 8500], ['1,250만원', 12500000],
  ])('%s → %d', (text, won) => expect(parseWon(text)).toBe(won));

  it.each(['12,50원', '1,2500', '$4.99', 'USD 12', '4.40', '12,5OO원', '약 만원쯤', '12,500원 외', '1,234.567', '', '원', '9,999,999,999,999'])('확실하지 않은 글자는 바꾸지 않는다: %s', (text) => expect(parseWon(text)).toBeNull());
});

describe('사진 안의 다른 숫자로 하는 검산', () => {
  const f = (o: Record<string, string>) => Object.entries(o).map(([name, amount_text]) => ({ name: name.replace(/\d$/, ''), amount_text }));
  it('영수증: 공급가액 + 부가세, 합계 − 포인트, 받은금액 − 거스름돈, 합계 = 카드 승인, 물건의 합', () => {
    expect(receiptEvidence(57000, f({ 공급가액: '51,818원', 부가세: '5,182원', 봉사료: '0원', 합계: '57,000원' }))).toBe(true);
    expect(receiptEvidence(85000, f({ 합계: '87,430', '포인트 사용': '-2,430' }))).toBe(true);
    expect(receiptEvidence(85000, f({ 합계: '87,430', '포인트 사용': '2,430' }))).toBe(true);
    expect(receiptEvidence(11400, f({ 합계: '11,400', 받은금액: '20,000', 거스름돈: '8,600' }))).toBe(true);
    expect(receiptEvidence(3500, f({ 합계: '3,500', 신용카드: '3,500' }))).toBe(true);
    expect(receiptEvidence(87430, f({ 면세물품: '38,300', 과세물품: '44,664', 부가세: '4,466' }))).toBe(true);
    expect(receiptEvidence(24500, f({ 물건1: '23,000원', 물건2: '2,500원', 배달팁: '3,000원', 쿠폰할인: '-4,000원' }))).toBe(true);
  });
  it('한 자리를 잘못 읽으면 맞지 않는다', () => {
    expect(receiptEvidence(51000, f({ 공급가액: '51,818원', 부가세: '5,182원', 합계: '51,000원' }))).toBe(false);
    expect(receiptEvidence(35000, f({ 합계: '87,430', '포인트 사용': '-2,430', 결제대상금액: '35,000' }))).toBe(false);
  });
  it('받은 현금이나 같은 이름의 줄은 근거가 아니다', () => {
    expect(receiptEvidence(20000, f({ 합계: '20,000', 받은금액: '20,000' }))).toBe(false);
    expect(receiptEvidence(4500, f({ 합계1: '4,500', 합계2: '4,500' }))).toBe(false);
  });
  it('통장: 잔액의 차이가 거래 금액과 같다 (최신이 위든 아래든)', () => {
    const rows = [
      { amount: 50000, income: false, balance: 3437300 },
      { amount: 38900, income: false, balance: 3487300 },
      { amount: 2750000, income: true, balance: 3526200 },
      { amount: 8500, income: false, balance: 776200 },
    ];
    expect(balanceChain(rows).map((c) => c.mark)).toEqual(['ok', 'ok', 'ok', null]);
    expect(balanceChain([...rows].reverse()).map((c) => c.mark)).toEqual([null, 'ok', 'ok', 'ok']);
    expect(balanceChain(rows).map((c) => c.signed)).toEqual([-50000, -38900, 2750000, null]);
    expect(balanceChain([{ ...rows[0]!, amount: 60000 }, ...rows.slice(1)])[0]).toEqual({ mark: 'broken', signed: -50000 });
  });
});

describe('날짜와 시각', () => {
  it('연도가 없으면 오늘을 넘지 않는 가장 가까운 해, 없는 날짜·오늘보다 뒤면 쓰지 않는다', () => {
    const d = (year: number | null, month: number | null, day: number | null, day_word: string | null = null) => resolveDate({ year, month, day, day_word }, TODAY);
    expect(d(null, 12, 15)).toBe('2026-12-15');
    expect(d(null, 12, 30)).toBe('2025-12-30');
    expect(d(26, 12, 11)).toBe('2026-12-11');
    expect(d(null, 2, 29)).toBe('2024-02-29');
    expect(d(2026, 12, 17)).toBeNull();
    expect(d(2026, 2, 30)).toBeNull();
    expect(d(null, null, null, '어제')).toBe('2026-12-15');
    expect(d(null, null, null)).toBeNull();
  });
  it('시각', () => {
    expect([resolveTime('8:05'), resolveTime('20:47:31'), resolveTime('24:10'), resolveTime('오후 8:47'), resolveTime(null)]).toEqual(['08:05', '20:47', null, null, null]);
  });
});

describe('두 모델이 읽은 것 맞춰 보기 (mergeScans)', () => {
  it('같은 금액이면 확정한다', () => {
    const r = mergeScans(scan('receipt', [row({ amount_text: '24,500원' })]), scan('receipt', [row({ amount_text: '24500' })]), TODAY);
    expect(r).toHaveLength(1);
    expect(r[0]).toMatchObject({ amount: 24500, sure: true, other: null, date: '2026-12-15', time: '12:00', box: [0.7, 0.1, 0.95, 0.13] });
  });
  it('다르고 근거도 없으면 확정하지 않고, 다른 모델이 읽은 값을 함께 준다', () => {
    const r = mergeScans(scan('receipt', [row({ amount_text: '24,500원' })]), scan('receipt', [row({ amount_text: '24,600원' })]), TODAY);
    expect(r[0]).toMatchObject({ amount: 24500, sure: false, other: 24600 });
  });
  it('다르지만 사진 안의 계산이 한쪽만 맞다고 하면 그 값으로 확정한다', () => {
    const good = [{ name: '공급가액', amount_text: '51,818' }, { name: '부가세', amount_text: '5,182' }];
    const r = mergeScans(scan('receipt', [row({ amount_text: '51,000' })], good), scan('receipt', [row({ amount_text: '57,000' })], good), TODAY);
    expect(r[0]).toMatchObject({ amount: 57000, sure: true, other: 51000 });
  });
  it('둘 다 근거가 있으면(합계와 결제 금액) 사용자가 고른다', () => {
    const figs = [{ name: '면세', amount_text: '80,000' }, { name: '과세', amount_text: '7,430' }, { name: '합계', amount_text: '87,430' }, { name: '포인트', amount_text: '-2,430' }];
    const r = mergeScans(scan('receipt', [row({ amount_text: '85,000' })], figs), scan('receipt', [row({ amount_text: '87,430' })], figs), TODAY);
    expect(r[0]).toMatchObject({ amount: 85000, sure: false, other: 87430 });
  });
  it('대조할 모델이 없으면 사진 안의 계산으로만 확정한다', () => {
    expect(mergeScans(scan('receipt', [row()]), null, TODAY)[0]!.sure).toBe(false);
    expect(mergeScans(scan('receipt', [row()], [{ name: '합계', amount_text: '1,000' }, { name: '카드', amount_text: '1,000' }]), null, TODAY)[0]!.sure).toBe(true);
  });
  it('두 모델 다 흐리다고 했으면 같은 값이어도 근거가 있어야 확정한다', () => {
    const dim = row({ clear: false });
    expect(mergeScans(scan('receipt', [dim]), scan('receipt', [dim]), TODAY)[0]!.sure).toBe(false);
  });
  it('금액으로 바꿀 수 없는 글자는 비워 두고 사용자가 넣는다', () => {
    expect(mergeScans(scan('receipt', [row({ amount_text: '$4.99' })]), scan('receipt', [row({ amount_text: '$4.99' })]), TODAY)[0]).toMatchObject({ amount: null, sure: false });
  });

  const bank = (over: Record<number, Partial<RawRow>> = {}) =>
    [
      row({ title: '박지민', amount_text: '-50,000원', balance_text: '3,437,300원', time: '21:10' }),
      row({ title: '쿠팡', amount_text: '-38,900원', balance_text: '3,487,300원', time: '19:22' }),
      row({ title: '한빛소프트', type: 'income', amount_text: '2,750,000원', balance_text: '3,526,200원', time: '09:00' }),
      row({ title: '김밥천국', amount_text: '-8,500원', balance_text: '776,200원', time: '08:31' }),
    ].map((r, i) => ({ ...r, ...over[i] }));
  it('통장: 잔액이 맞는 쪽으로 정하고, 수입·지출도 잔액으로 바로잡는다', () => {
    const r = mergeScans(scan('statement', bank({ 1: { amount_text: '-38,800원' }, 2: { type: 'expense' } })), scan('statement', bank()), TODAY);
    expect(r.map((x) => [x.type, x.amount, x.sure])).toEqual([['expense', 50000, true], ['expense', 38900, true], ['income', 2750000, true], ['expense', 8500, true]]);
  });
  it('통장: 둘이 똑같이 잘못 읽어도 잔액과 맞지 않으면 확정하지 않는다', () => {
    const wrong = bank({ 1: { amount_text: '-33,900원' } });
    expect(mergeScans(scan('statement', wrong), scan('statement', wrong), TODAY)[1]).toMatchObject({ amount: 33900, sure: false });
  });
  it('한쪽이 줄을 빠뜨려도 나머지가 밀리지 않고, 빠진 줄은 확인이 필요한 줄로 제자리에 들어간다', () => {
    const no = (rows: RawRow[]) => rows.map((r) => ({ ...r, balance_text: null }));
    const all = no(bank());
    const r = mergeScans(scan('statement', [all[0]!, all[2]!, all[3]!]), scan('statement', all), TODAY);
    expect(r.map((x) => [x.title, x.sure])).toEqual([['박지민', true], ['쿠팡', false], ['한빛소프트', true], ['김밥천국', true]]);
  });
  it('수입·지출이 갈리고 잔액도 없으면 확정하지 않는다', () => {
    const a = [row({ title: '이서연', type: 'income', amount_text: '35,000원' }), row({ title: 'CU', amount_text: '5,000원', time: '13:00' })];
    const r = mergeScans(scan('statement', a), scan('statement', [{ ...a[0]!, type: 'expense' }, a[1]!]), TODAY);
    expect(r.map((x) => x.sure)).toEqual([false, true]);
  });
  it('취소된 줄과 그 원래 결제는 함께 빠진다', () => {
    const rows = [row({ title: '스타벅스', amount_text: '5,600원' }), row({ title: '쿠팡이츠', amount_text: '21,900원' }), row({ title: '쿠팡이츠 (취소)', amount_text: '21,900원', canceled: true }), row({ title: '다이소', amount_text: '-12,000원' })];
    const r = mergeScans(scan('statement', rows), scan('statement', rows), TODAY);
    expect(r.map((x) => x.canceled)).toEqual([false, true, true, true]); // 빼기가 혼자 붙은 줄도 취소다
  });
  it('고정 지출 메모: 날짜는 매달 며칠, 적힌 합계와 맞으면 대조 없이도 확정한다', () => {
    const rows = [row({ type: 'fixed', title: '월세', amount_text: '50만원', month: null, day: 10, time: null }), row({ type: 'fixed', title: '관리비', amount_text: '7만 8천원', month: null, day: null, time: null })];
    const r = mergeScans(scan('fixed_memo', rows, [{ name: '합계', amount_text: '578,000' }]), null, TODAY);
    expect(r.map((x) => [x.title, x.amount, x.day, x.date, x.sure])).toEqual([['월세', 500000, 10, null, true], ['관리비', 78000, null, null, true]]);
  });
  it('적힌 날짜를 쓸 수 없거나 두 모델이 다르게 읽었으면 표시한다', () => {
    const r = mergeScans(scan('receipt', [row({ year: 2026, month: 12, day: 20 })]), scan('receipt', [row({ day: 10 })]), TODAY);
    expect(r[0]).toMatchObject({ date: null, date_unsure: true, sure: true });
    expect(mergeScans(scan('receipt', [row({ day: 11 })]), scan('receipt', [row({ day: 10 })]), TODAY)[0]).toMatchObject({ date: '2026-12-11', date_unsure: true });
  });
  it('돈의 기록이 없는 사진이면 아무것도 만들지 않는다', () => expect(mergeScans(scan('none', [row()]), null, TODAY)).toEqual([]));

  it('버튼에 가려진 금액: 하나라도 흐리다고 했으면 같아도 묻고, 못 읽은 줄도 빠뜨리지 않는다', () => {
    const seen = row({ title: '쿠팡', amount_text: '-24,680원', clear: false, time: '17:05' });
    const none = { ...seen, amount_text: null };
    const top = row({ title: '김민수', amount_text: '-20,000원' });
    const st = (...rows: RawRow[]) => scan('statement', rows);
    expect(mergeScans(st(top, seen), st(top, { ...seen, clear: true }), TODAY, true)[1]).toMatchObject({ amount: 24680, sure: false });
    expect(mergeScans(st(top, none), st(top, seen), TODAY, true)[1]).toMatchObject({ amount: 24680, sure: false }); // 한쪽만 읽었으면 그 값을 보여 준다
    for (const other of [none, seen]) expect(mergeScans(st(top), st(top, other), TODAY, true).map((r) => r.title)).toEqual(['김민수', '쿠팡']);
    expect(mergeScans(st(top), st(top, { ...none, title: null }), TODAY, true)).toHaveLength(1);
    // 둘 다 못 읽었다고 한 줄 때문에 느린 모델을 기다리지 않는다 (앱이 그 줄만 다시 읽힌다)
    expect(agreement(st(top, none), st(top, none), TODAY, true)).toBe('same');
    expect(agreement(st(top, seen), st(top, seen), TODAY, true)).toBe('same');
    expect(agreement(st(top, none), st(top, seen), TODAY, true)).toBe('same');
    expect(agreement(st(top), st(top, none), TODAY, true)).toBe('same');
    expect(agreement(st(top), st(top, { ...seen, clear: true }), TODAY, true)).toBeNull(); // 또렷한 줄을 빠뜨렸으면 더 기다린다
    expect(agreement(st(top, seen), st(top, seen), TODAY, false)).toBeNull();
  });
  it('흐린 사진: 둘이 같아도 검산이 맞아야 확정한다', () => {
    const one = scan('receipt', [row({ amount_text: '24,500원' })]);
    expect(mergeScans(one, one, TODAY, false)[0]).toMatchObject({ amount: 24500, sure: false });
    const proven = scan('receipt', [row({ amount_text: '24,500원' })], [{ name: '합계', amount_text: '24,500' }, { name: '신용카드', amount_text: '24,500' }]);
    expect(mergeScans(proven, proven, TODAY, false)[0]!.sure).toBe(true);
    expect(mergeScans(proven, null, TODAY, false)[0]!.sure).toBe(false); // 검산이 맞아도 하나만 읽었으면 묻는다
    expect(mergeScans(one, proven, TODAY, false)[0]!.sure).toBe(true);
    expect(mergeScans(scan('receipt', [row({ amount_text: '24,600원' })]), proven, TODAY, false)[0]).toMatchObject({ amount: 24500, sure: false, other: 24600 });
  });
  it('또렷함은 모델의 말이 아니라 글자 높이와 번짐의 폭으로 정한다', () => {
    const s = scan('receipt', [row({ box: [100, 700, 130, 950] })]); // 글자 높이 30/1000
    expect(isLegible(null, [s])).toBeNull();
    expect(isLegible(1.2, [s, s])).toBe(true);
    expect(isLegible(5, [s, s])).toBe(false);
    expect(isLegible(2.5, [s, scan('receipt', [row({ box: [100, 700, 115, 950] })])])).toBe(false); // 더 작게 본 쪽으로
    const noBox = scan('fixed_memo', [row({ box: null })]); // 자리를 모르면 글자가 작다고 보고 정한다
    expect([isLegible(0.6, [noBox]), isLegible(3, [noBox])]).toEqual([true, false]);
  });
  it('두 답이 사진 전체에서 같은가', () => {
    const s = scan('statement', [row({ title: '쿠팡', amount_text: '-38,900원' }), row({ title: '김밥천국 역삼', amount_text: '-8,500원', time: '13:10' })]);
    const but = (over: Partial<RawRow>) => scan('statement', [s.rows[0]!, { ...s.rows[1]!, ...over }]);
    expect(agreement(s, s, TODAY, true)).toBe('same');
    expect(agreement(s, but({ amount_text: '-8,600원' }), TODAY, true)).toBeNull();
    expect(agreement(s, but({ type: 'income' }), TODAY, true)).toBeNull();
    expect(agreement(s, but({ day: 14 }), TODAY, true)).toBeNull();
    expect(agreement(s, but({ title: '투썸' }), TODAY, true)).toBe('money');
    expect(agreement(s, but({ time: '13:40' }), TODAY, true)).toBe('money');
    expect(agreement(s, scan('statement', s.rows.slice(0, 1)), TODAY, true)).toBeNull();
    expect(agreement(s, s, TODAY, false)).toBeNull(); // 흐리면 같아도 더 기다린다
    expect(agreement(scan('none', []), scan('none', []), TODAY, true)).toBe('same');
  });

  it('이름 비교와 짝짓기', () => {
    expect(similar('스타벅스 강남점', '스타벅스강남점')).toBe(1);
    expect(similar('쿠팡', '넷플릭스')).toBe(0);
    const p = (amount: number, title: string) => ({ amount, title, time: null, date: null });
    expect(pairRows([p(1, '가나'), p(2, '다라')], [p(9, '마바'), p(1, '가나'), p(2, '다라')])).toEqual([1, 2]);
  });
});

describe('모델을 부르는 순서 (readWithModels)', () => {
  const MODELS = { main: 'main', spare: 'spare', checks: ['c1', 'c2'] };
  const T = { spareAfterMs: 40, namesMs: 80, giveUpMainMs: 160, soloMs: 220, graceMs: 60, totalMs: 400 };
  const same = () => 'same' as const;
  const S = scan('receipt', [row()]);
  /** 모델마다 몇 ms 뒤에 무엇을 답하는지 */
  const reader = (plan: Record<string, [number, RawScan | string]>) => {
    const calls: string[] = [];
    const read = (model: string, o: { signal: AbortSignal }) => {
      calls.push(model);
      const [ms, what] = plan[model]!;
      return new Promise<{ scan: RawScan | null; run: { attempts: number; tokensIn: number; tokensOut: number; keyId: string } }>((resolve, reject) => {
        const t = setTimeout(() => (typeof what === 'string' ? reject(new GeminiError(what as 'timeout', what)) : resolve({ scan: what, run: { attempts: 1, tokensIn: 1, tokensOut: 1, keyId: 'k' } })), ms);
        o.signal.addEventListener('abort', () => {
          clearTimeout(t);
          reject(new GeminiError('aborted', 'aborted'));
        });
      });
    };
    return { read, calls };
  };
  it('기본 모델과 대조 모델들을 함께 부르고, 먼저 끝난 것을 미리 알린다. 기본 모델이 답하면 대조와 맞춰 끝낸다', async () => {
    const { read, calls } = reader({ main: [30, S], spare: [5, S], c1: [5, S], c2: [5_000, S] });
    const onFirst = vi.fn();
    const r = await readWithModels(MODELS, read, { onFirst, timing: { ...T, spareAfterMs: 2_000, totalMs: 3_000 }, judge: same });
    expect(calls).toEqual(['main', 'c1', 'c2']); // 제때 끝나면 예비는 부르지 않는다
    expect(onFirst).toHaveBeenCalledTimes(1);
    expect(r).toMatchObject({ mainModel: 'main', attempts: 2 });
    expect(r.check).not.toBeNull();
  });
  it('대조 모델 둘이 사진 전체를 똑같이 읽었으면 기본 모델을 기다리지 않는다', async () => {
    const { read } = reader({ main: [5_000, S], spare: [5_000, S], c1: [5, S], c2: [15, S] });
    const t = Date.now();
    expect(await readWithModels(MODELS, read, { timing: { ...T, namesMs: 2_000, giveUpMainMs: 2_000, soloMs: 3_000, totalMs: 4_000 }, judge: same })).toMatchObject({ mainModel: 'c1' });
    expect(Date.now() - t).toBeLessThan(1_000);
  });
  it('금액은 같고 이름이나 시각만 다르면 정해 둔 만큼만 더 기다린다', async () => {
    const { read } = reader({ main: [5_000, S], spare: [5_000, S], c1: [5, S], c2: [5, S] });
    const t = Date.now();
    await readWithModels(MODELS, read, { timing: T, judge: () => 'money' });
    expect(Date.now() - t).toBeGreaterThanOrEqual(T.namesMs - 5);
    expect(Date.now() - t).toBeLessThan(T.giveUpMainMs);
  });
  it('같다고 볼 수 없으면 바로 예비 모델을 부르고, 예비와 맞는 대조가 있으면 끝낸다', async () => {
    const other = scan('receipt', [row({ amount_text: '9,000원' })]);
    const { read, calls } = reader({ main: [5_000, S], spare: [10, S], c1: [2, other], c2: [2, S] });
    const t = Date.now();
    const r = await readWithModels(MODELS, read, { timing: { ...T, spareAfterMs: 2_000, giveUpMainMs: 3_000, totalMs: 4_000 }, judge: (a, b) => (a === b ? 'same' : null) });
    expect(Date.now() - t).toBeLessThan(1_000);
    expect(calls).toEqual(['main', 'c1', 'c2', 'spare']);
    expect(r).toMatchObject({ mainModel: 'spare', main: S, check: S });
  });
  it('대조끼리 다르고 나은 모델이 모두 답이 없으면, 다른 그대로 돌려준다 (사용자가 고른다)', async () => {
    const other = scan('receipt', [row({ amount_text: '9,000원' })]);
    const { read } = reader({ main: [5_000, S], spare: [5_000, S], c1: [2, S], c2: [2, other] });
    const t = Date.now();
    expect(await readWithModels(MODELS, read, { timing: T })).toMatchObject({ mainModel: 'c1', main: S, check: other });
    expect(Date.now() - t).toBeLessThan(T.giveUpMainMs + 60);
  });
  it('기본 모델이 한도를 다 썼으면 예비 모델이 대신 읽는다', async () => {
    const { read, calls } = reader({ main: [1, 'quota_exhausted'], spare: [10, S], c1: [20, S], c2: [5_000, S] });
    const r = await readWithModels(MODELS, read, { timing: T, judge: same });
    expect(calls).toEqual(['main', 'c1', 'c2', 'spare']);
    expect(r).toMatchObject({ mainModel: 'spare' });
    expect(r.check).not.toBeNull();
  });
  it('하나만 읽었으면 기다리다가 대조 없이 끝낸다', async () => {
    const { read } = reader({ main: [5_000, S], spare: [5_000, S], c1: [10, S], c2: [1, 'upstream_error'] });
    const t = Date.now();
    expect(await readWithModels(MODELS, read, { timing: T, judge: same })).toMatchObject({ mainModel: 'c1', check: null });
    expect(Date.now() - t).toBeLessThan(T.soloMs + 60);
  });
  it('다른 모델이 모두 실패하면 기본 모델만으로 끝낸다 (대조 없음)', async () => {
    const { read } = reader({ main: [20, S], spare: [1, 'upstream_error'], c1: [1, 'upstream_error'], c2: [1, 'upstream_error'] });
    expect(await readWithModels(MODELS, read, { timing: T })).toMatchObject({ mainModel: 'main', check: null });
  });
  it('모두 실패하면 이유를 돌려주고, 취소하면 바로 멈춘다', async () => {
    const bad = reader({ main: [1, 'quota_exhausted'], spare: [4, 'upstream_error'], c1: [2, 'upstream_error'], c2: [3, 'upstream_error'] });
    expect(await readWithModels(MODELS, bad.read, { timing: T })).toMatchObject({ main: null, errorCode: 'upstream_error' });
    const slow = reader({ main: [5_000, S], spare: [5_000, S], c1: [5_000, S], c2: [5_000, S] });
    const ctrl = new AbortController();
    setTimeout(() => ctrl.abort(), 20);
    await expect(readWithModels(MODELS, slow.read, { timing: T, signal: ctrl.signal })).rejects.toMatchObject({ code: 'aborted' });
  });
  it('기본 모델이 "기록이 없다"고 해도 다른 모델이 읽었으면 그것을 쓴다 (대조 없음 → 사용자가 확인)', async () => {
    const { read } = reader({ main: [1, scan('none', [])], spare: [5_000, S], c1: [5, S], c2: [5_000, S] });
    expect(await readWithModels(MODELS, read, { timing: T })).toMatchObject({ mainModel: 'c1', check: null });
  });
});

describe('이미 적은 내역인지, 메모', () => {
  const past = { kind: 'expense' as const, amount: 5600, memo: '스타벅스 역삼역점', local_date: '2026-12-15', occurred_at: new Date('2026-12-15T03:00:00Z'), fixed_id: null };
  const r = { type: 'expense' as const, amount: 5600, date: '2026-12-15', time: '18:30', title: '스타벅스 역삼역' };
  it('같은 날 같은 금액이고 이름이 비슷하거나 시각이 가까우면 같은 것이다', () => {
    expect(isSameRecord(r, past)).toBe(true);
    expect(isSameRecord({ ...r, title: '투썸플레이스' }, past)).toBe(false);
    expect(isSameRecord({ ...r, title: '투썸플레이스', time: '12:05' }, past)).toBe(true);
    expect(isSameRecord({ ...r, amount: 5700 }, past)).toBe(false);
    expect(isSameRecord({ ...r, date: '2026-12-14' }, past)).toBe(false);
    expect(isSameRecord({ ...r, type: 'income' }, past)).toBe(false);
  });
  it('금액을 읽지 못한 줄은 같은 날 같은 시각에 이름이 비슷하면 같은 것이다', () => {
    expect(isSameRecord({ ...r, amount: null, time: '12:00' }, past)).toBe(true);
    expect(isSameRecord({ ...r, amount: null }, past)).toBe(false);
    expect(isSameRecord({ ...r, amount: null, time: '12:00', title: '투썸플레이스' }, past)).toBe(false);
  });
  it('고정 지출에서 나온 기록은 빠져나간 날이 사흘까지 달라도 같은 것이다', () => {
    const fixed = { ...past, memo: '넷플릭스', amount: 17000, fixed_id: 3 };
    expect(isSameRecord({ ...r, title: '넷플릭스서비시스', amount: 17000, date: '2026-12-13' }, fixed)).toBe(true);
    expect(isSameRecord({ ...r, title: '넷플릭스', amount: 17000, date: '2026-12-09' }, fixed)).toBe(false);
  });
  it('메모는 가게 이름과 산 것', () => {
    expect(memoOf({ title: 'GS25 역삼센터점', goods: ['삼각김밥', '바나나우유'], goods_count: 5 })).toBe('GS25 역삼센터점 · 삼각김밥 외 4');
    expect(memoOf({ title: '쿠팡', goods: [], goods_count: null })).toBe('쿠팡');
    expect(memoOf({ title: null, goods: ['우유'], goods_count: 1 })).toBe('우유');
    expect(memoOf({ title: null, goods: [], goods_count: null })).toBeNull();
  });
});

describe('API', () => {
  let db: TestDb;
  let app: Awaited<ReturnType<typeof startTestApp>>;
  let alice: TestUser;
  let bob: TestUser;
  const realNow = clock.now;
  const PNG = Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), Buffer.from('photo-bytes')]);
  let sent: Array<{ model: string; body: string }> = [];
  let answer: (model: string) => RawScan | number = () => scan('none', []);

  const service = () =>
    new MoneyScanService({
      models: { main: 'm-main', spare: null, checks: ['m-check'] },
      poolOf: ((pools) => (m: string) => pools.get(m) ?? (pools.set(m, new GeminiKeyPool(['money-key'])), pools.get(m)!))(new Map<string, GeminiKeyPool>()),
      timing: { spareAfterMs: 1_000, namesMs: 1_500, giveUpMainMs: 2_000, soloMs: 3_000, graceMs: 1_000, totalMs: 4_000 },
      gemini: {
        tuning: { stream: false, maxLaunches: 1, minAttemptMs: 1 },
        fetchImpl: async (url, init) => {
          const model = /models\/([^:]+):/.exec(url)![1]!;
          sent.push({ model, body: String(init.body) });
          const a = answer(model);
          if (typeof a === 'number') return new Response(JSON.stringify({ error: { code: a, message: 'x' } }), { status: a });
          return new Response(JSON.stringify({ candidates: [{ content: { parts: [{ text: JSON.stringify(a) }] }, finishReason: 'STOP' }], usageMetadata: { promptTokenCount: 10, candidatesTokenCount: 5 } }), { headers: { 'content-type': 'application/json' } });
        },
      },
    });
  const upload = async (user: TestUser, bytes: Buffer = PNG, q = '') => {
    const form = new FormData();
    form.append('image', new Blob([new Uint8Array(bytes)]), 'p.png');
    return app.call('POST', `/money/scans?wait=5${q}`, { token: user.token, form });
  };
  const finish = async (user: TestUser, id: string) => {
    for (;;) {
      const { scan: s } = (await app.as(user).get(`/money/scans/${id}?wait=5&seen=checking`)).body as { scan: { status: string; rows: Array<Record<string, unknown>>; error: { code: string } | null } };
      if (s.status === 'done' || s.status === 'failed') return s;
    }
  };

  beforeAll(async () => {
    db = await createTestDb();
    app = await startTestApp();
    alice = await app.signup('앨리스');
    bob = await app.signup('밥');
  }, 60_000);
  beforeEach(() => {
    clock.now = () => new Date('2026-12-16T06:00:00Z');
    sent = [];
    __setMoneyScansForTests(service());
  });
  afterEach(() => {
    clock.now = realNow;
  });
  afterAll(async () => {
    __setMoneyScansForTests(null);
    await app.close();
    await db.end();
  });

  it('사진 1장 → 초안: 카테고리는 이름으로 찾고, 온도는 0, 사진과 내용은 DB 에 남지 않는다', async () => {
    answer = () => scan('receipt', [row({ title: '메가커피', amount_text: '11,400', category: '카페', goods: ['아메리카노', '케이크'], goods_count: 3, time: '14:05' })]);
    const r = await upload(alice);
    expect(r.status).toBe(202);
    const s = await finish(alice, r.body.scan.id);
    const cats = (await app.as(alice).get('/money/categories')).body.categories as Array<{ id: number; name: string }>;
    expect(s.rows).toEqual([expect.objectContaining({ type: 'expense', amount: 11400, sure: true, memo: '메가커피 · 아메리카노 외 2', date: '2026-12-15', time: '14:05', category_id: cats.find((c) => c.name === '카페')!.id, skip: null })]);
    expect(sent.map((x) => x.model).sort()).toEqual(['m-check', 'm-main']);
    for (const x of sent) expect(JSON.parse(x.body).generationConfig.temperature).toBe(0);
    const logs = await query<Record<string, unknown>>(pool, `SELECT * FROM ai_usage_logs WHERE kind = 'money_scan'`);
    expect(logs).toHaveLength(1);
    expect(JSON.stringify(logs)).not.toContain('메가커피');
  });

  it('앱이 잰 번짐이 크면 둘이 똑같이 읽었어도 확정하지 않고 흐린 사진이라고 알린다', async () => {
    answer = () => scan('receipt', [row({ amount_text: '86,717원' })]);
    const soft = await finish(alice, (await upload(alice, PNG, '&blur=6.2')).body.scan.id);
    expect(soft).toMatchObject({ status: 'done', blurry: true, rows: [expect.objectContaining({ amount: 86717, sure: false })] });
    __setMoneyScansForTests(service());
    const sharp = await finish(alice, (await upload(alice, PNG, '&blur=0.9')).body.scan.id);
    expect(sharp).toMatchObject({ status: 'done', blurry: false, rows: [expect.objectContaining({ amount: 86717, sure: true })] });
  });

  it('한 줄만 잘라 다시 보내면(row=1) 빠른 대조 모델로 읽는다', async () => {
    answer = () => scan('receipt', [row({ title: '쿠팡', amount_text: '-24,680원', clear: false, time: '17:05' })]);
    const s = await finish(alice, (await upload(alice, PNG, '&row=1')).body.scan.id);
    expect(sent.map((x) => x.model)).toEqual(['m-check']);
    expect(sent[0]!.body).toContain('한 줄만 잘라');
    expect(s.rows).toEqual([expect.objectContaining({ amount: 24680, sure: false, time: '17:05' })]);
  });

  it('남의 사진은 볼 수 없고, 버리면 바로 없어진다', async () => {
    answer = () => scan('receipt', [row()]);
    const id = (await upload(alice)).body.scan.id as string;
    expect((await app.as(bob).get(`/money/scans/${id}`)).status).toBe(404);
    await app.call('DELETE', `/money/scans/${id}`, { token: bob.token });
    expect((await app.as(alice).get(`/money/scans/${id}`)).status).toBe(200);
    await app.call('DELETE', `/money/scans/${id}`, { token: alice.token });
    expect((await app.as(alice).get(`/money/scans/${id}`)).status).toBe(404);
  });

  it('같은 사진을 다시 보내면 하던 작업을 돌려주고, 사진이 아니거나 로그인하지 않았으면 받지 않는다', async () => {
    answer = () => scan('receipt', [row()]);
    const a = (await upload(alice)).body.scan.id;
    expect((await upload(alice)).body.scan.id).toBe(a);
    expect((await upload(alice, Buffer.from('not an image'))).body.error.code).toBe('UNSUPPORTED_IMAGE');
    expect((await app.call('POST', '/money/scans')).status).toBe(401);
  });

  it('돈의 기록이 없는 사진, 모델이 모두 실패한 사진은 이유를 알려 준다', async () => {
    answer = () => scan('none', []);
    expect((await finish(alice, (await upload(alice)).body.scan.id)).error!.code).toBe('NO_AMOUNT');
    __setMoneyScansForTests(service());
    answer = () => 503;
    expect((await finish(alice, (await upload(alice)).body.scan.id)).error!.code).toBe('AI_UNSTABLE');
  });

  it('여러 건을 한 번에 저장한다. 하나라도 잘못되면 아무것도 저장하지 않고, 같은 묶음은 두 번 저장하지 않는다', async () => {
    const a = app.as(bob);
    const cats = (await a.get('/money/categories')).body.categories as Array<{ id: number; name: string; is_fixed: boolean }>;
    const id = (n: string) => cats.find((c) => c.name === n)!.id;
    const rec = (amount: number, category_id = id('식비'), kind = 'expense', occurred_at = '2026-12-15T12:00:00+09:00') => ({ kind, category_id, amount, memo: '가게', occurred_at });
    const count = async () => (await a.get('/money/records?month=2026-12')).body.count as number;
    const batch = crypto.randomUUID();
    expect((await a.post('/money/batch', { batch_id: batch, records: [rec(1000), rec(2000, id('월급'))] })).body.error.code).toBe('CATEGORY_KIND_MISMATCH');
    expect((await a.post('/money/batch', { batch_id: batch, records: [rec(1000), rec(2000, id('식비'), 'expense', '2026-12-18T12:00:00+09:00')] })).status).toBe(403);
    expect((await a.post('/money/batch', { batch_id: batch, records: [rec(1000), rec(0)] })).status).toBe(400);
    expect(await count()).toBe(0);
    const body = { batch_id: batch, records: [rec(1000), rec(2750000, id('월급'), 'income')], fixed: [{ name: '월세', amount: 550000, day: 5 }] };
    const [x, y] = await Promise.all([a.post('/money/batch', body), a.post('/money/batch', body)]);
    expect([x.status, y.status]).toEqual([201, 201]);
    expect(x.body).toEqual({ records: 2, fixed: 1 });
    expect(await count()).toBe(3); // 2건 + 이미 지난 5일의 월세
    expect((await a.get('/money/fixed')).body.items).toHaveLength(1);
    expect((await a.post('/money/batch', { batch_id: crypto.randomUUID() })).status).toBe(400);
  });

  it('금액이 가려진 줄도 이미 적은 내역이면 빼 두고, 적어 둔 금액을 보여 준다', async () => {
    const cats = (await app.as(bob).get('/money/categories')).body.categories as Array<{ id: number; kind: string }>;
    const made = await app.call('POST', '/money/records', { token: bob.token, body: { kind: 'expense', category_id: cats.find((c) => c.kind === 'expense')!.id, amount: 24680, memo: '쿠팡', occurred_at: '2026-12-12T08:05:00Z' } });
    expect(made.status).toBe(201);
    answer = () => scan('statement', [row({ title: '쿠팡', amount_text: null, clear: false, day: 12, time: '17:05' }), row({ title: '김민수', amount_text: '-20,000원', day: 14 })]);
    const s = await finish(bob, (await upload(bob, PNG, '&blur=0.9')).body.scan.id);
    expect(s.rows.map((r) => [r.title, r.amount, r.skip])).toEqual([['쿠팡', 24680, 'duplicate'], ['김민수', 20000, null]]);
  });

  it('이미 적은 내역은 빼 두고, 같은 가게는 전에 고른 카테고리를 따른다', async () => {
    const a = app.as(bob);
    const cats = (await a.get('/money/categories')).body.categories as Array<{ id: number; name: string }>;
    const shopping = cats.find((c) => c.name === '쇼핑')!.id;
    await a.post('/money/records', { kind: 'expense', category_id: shopping, amount: 12000, memo: '다이소 강남본점', occurred_at: '2026-12-14T15:00:00+09:00' });
    const rows = [
      row({ title: '다이소 강남본점', amount_text: '12,000원', day: 14, time: null, category: '식비' }),
      row({ title: '다이소 강남본점', amount_text: '7,000원', day: 15, time: null, category: '식비' }),
    ];
    answer = () => scan('statement', rows);
    const s = await finish(bob, (await upload(bob)).body.scan.id);
    expect(s.rows.map((r) => [r.amount, r.skip, r.category_id])).toEqual([[12000, 'duplicate', shopping], [7000, null, shopping]]);
    // 고정 지출 메모: 이미 등록한 이름은 빼 둔다
    answer = () => scan('fixed_memo', [row({ type: 'fixed', title: '월세', amount_text: '55만원', month: null, day: 5 }), row({ type: 'fixed', title: '통신비', amount_text: '4만5천', month: null, day: 25 })]);
    const f = await finish(bob, (await upload(bob, Buffer.concat([PNG, Buffer.from('2')]), '&fixed=1')).body.scan.id);
    expect(f.rows.map((r) => [r.title, r.amount, r.day, r.skip])).toEqual([['월세', 550000, 5, 'duplicate'], ['통신비', 45000, 25, null]]);
  });
});
