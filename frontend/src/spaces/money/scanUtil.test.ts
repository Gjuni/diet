import { describe, expect, it } from 'vitest';
import type { MoneyCategory, ScanRow } from '../../api/types';
import { tallSlices } from '../../lib/image';
import { alignBoxes, applyReread, batchOf, draftsOf, dropRepeated, inheritDates, pickReread, problemOf, rowBand, stripView, sumsOf, textLines, typedAmount, withType } from './scanUtil';

const D = { today: '2026-12-16', now: '15:30' };
const row = (over: Partial<ScanRow> = {}): ScanRow => ({ type: 'expense', amount: 5600, sure: true, other: null, title: '스타벅스', memo: '스타벅스 · 라떼', date: '2026-12-15', time: '12:10', day: null, date_unsure: false, category_id: 3, skip: null, box: null, ...over });
const cat = (id: number, kind: 'income' | 'expense', is_fixed = false): MoneyCategory => ({ id, kind, name: `c${id}`, color: null, sort_order: id, is_fixed });

describe('사진에서 읽은 줄 → 초안', () => {
  it('사진에 날짜가 없으면 달력에서 고른 날 → 없으면 오늘, 시각이 없으면 오늘은 지금·다른 날은 정오', () => {
    const at = (r: Partial<ScanRow>, date?: string) => draftsOf([row(r)], 0, { ...D, date }).map((d) => [d.date, d.time])[0];
    expect(at({})).toEqual(['2026-12-15', '12:10']);
    expect(at({ date: null, time: null })).toEqual(['2026-12-16', '15:30']);
    expect(at({ date: null, time: null }, '2026-12-10')).toEqual(['2026-12-10', '12:00']);
    expect(at({ time: null })).toEqual(['2026-12-15', '12:00']);
  });
  it('금액을 읽지 못한 줄은 확인된 것으로 보지 않는다', () => expect(draftsOf([row({ amount: null })], 0, D)[0]).toMatchObject({ amount: 0, sure: false }));
});

describe('저장할 수 있는지', () => {
  const [d] = draftsOf([row()], 0, D);
  it('확인되지 않은 금액은 저장하지 않는다. 뺀 줄은 보지 않는다', () => {
    expect(problemOf(d!, D.today)).toBeNull();
    expect(problemOf({ ...d!, sure: false }, D.today)).toBe('금액을 확인해 주세요.');
    expect(problemOf({ ...d!, sure: false, out: 'removed' }, D.today)).toBeNull();
    expect(problemOf({ ...d!, amount: 0 }, D.today)).toBe('금액을 입력해 주세요.');
    expect(problemOf({ ...d!, categoryId: null }, D.today)).toBe('카테고리를 골라 주세요.');
    expect(problemOf({ ...d!, date: '2026-12-17' }, D.today)).toMatch('오늘까지');
  });
  it('고정 지출은 지출명과 매달 며칠인지가 있어야 한다', () => {
    const [f] = draftsOf([row({ type: 'fixed', title: '관리비', day: null, category_id: null })], 0, D);
    expect(problemOf(f!, D.today)).toBe('매달 며칠인지 골라 주세요.');
    expect(problemOf({ ...f!, day: 25 }, D.today)).toBeNull();
    expect(problemOf({ ...f!, day: 25, name: ' ' }, D.today)).toBe('지출명을 입력해 주세요.');
  });
});

describe('날짜 제목이 화면 밖에 있는 줄', () => {
  const at = (time: string, amount: number, date: string | null, title = '가게') => row({ time, amount, date, title });
  const a = draftsOf([at('21:00', 1000, '2026-12-14'), at('18:00', 2000, '2026-12-14'), at('12:00', 3000, '2026-12-14')], 0, D);
  const b = draftsOf([at('12:00', 3000, null), at('09:00', 4000, null), at('22:00', 5000, '2026-12-13')], 1, D);
  it('날짜를 모르면 "날짜 확인"이 붙는다. 달력에서 고른 날에 적는 중이면 그 날이다', () => {
    expect(b.map((d) => d.dateUnsure)).toEqual([true, true, false]);
    expect(draftsOf([row({ date: null })], 0, { ...D, date: '2026-12-10' })[0]!.dateUnsure).toBe(false);
  });
  it('앞 화면과 겹치는 줄이 있으면 첫 제목이 나오기 전의 줄은 모두 그 날짜다 → 겹친 줄은 빠진다', () => {
    const r = inheritDates([a, b], [0, 1]);
    expect(r[1]!.map((d) => [d.date, d.dateUnsure])).toEqual([['2026-12-14', false], ['2026-12-14', false], ['2026-12-13', false]]);
    expect(dropRepeated(r.flat()).map((d) => d.out)).toEqual([null, null, null, 'repeated', null, null]);
    // 아래쪽 화면을 먼저 골랐어도 같다
    expect(inheritDates([b, a], [0, 1])[0]!.map((d) => d.date)).toEqual(['2026-12-14', '2026-12-14', '2026-12-13']);
  });
  it('겹치는 줄이 없으면 같은 사진을 나눈 조각일 때만 앞의 날짜를 잇는다', () => {
    const c = draftsOf([at('07:00', 7000, null)], 1, D);
    expect(inheritDates([a, c], [0, 0])[1]![0]).toMatchObject({ date: '2026-12-14', dateUnsure: false });
    expect(inheritDates([a, c], [0, 1])[1]![0]).toMatchObject({ date: D.today, dateUnsure: true });
  });
});

describe('겹친 줄', () => {
  it('다른 사진에 같은 거래가 또 있으면 뒤의 것을 뺀다. 같은 사진 안의 같은 줄은 그대로 둔다', () => {
    const a = draftsOf([row(), row(), row({ amount: 100 })], 0, D);
    const b = draftsOf([row(), row({ amount: 100, time: '09:00' })], 1, D);
    expect(dropRepeated([...a, ...b]).map((d) => d.out)).toEqual([null, null, null, 'repeated', null]);
    // 이름을 조금 다르게 읽었거나, 한쪽이 날짜 제목을 잘못 이었어도 같은 거래다. 시각이 적혀 있지 않으면 날짜까지 같아야 한다
    const t = (over: Partial<ScanRow>) => dropRepeated([...draftsOf([row({ title: '카카오T', ...over })], 0, D), ...draftsOf([row({ title: '카카오', ...over, date: '2026-12-14' })], 1, D)])[1]!.out;
    expect([t({}), t({ time: null }), t({ date: '2026-12-11' })]).toEqual(['repeated', null, null]);
    // 앞 사진에 두 번 있던 거래가 뒤 사진에도 두 번 있으면 둘 다 겹친 것이다
    expect(dropRepeated([...a, ...draftsOf([row(), row()], 1, D)]).map((d) => d.out)).toEqual([null, null, null, 'repeated', 'repeated']);
  });
});

describe('고치고 저장하기', () => {
  const cats = [cat(1, 'income'), cat(3, 'expense'), cat(9, 'expense', true)];
  it('종류를 바꾸면 그 종류에 없는 카테고리는 비우고, 이름과 날짜는 옮겨 간다', () => {
    const [d] = draftsOf([row()], 0, D);
    expect(withType(d!, 'income', cats)).toMatchObject({ type: 'income', categoryId: null });
    expect(withType(withType(d!, 'income', cats), 'expense', cats).categoryId).toBeNull();
    expect(withType(d!, 'fixed', cats)).toMatchObject({ type: 'fixed', name: '스타벅스', day: 15 });
  });
  it('뺀 줄은 보내지 않고, 고정 지출은 따로 보낸다', () => {
    const list = draftsOf([row(), row({ skip: 'duplicate' }), row({ type: 'income', amount: 35000, category_id: 1, memo: ' ' }), row({ type: 'fixed', title: '월세', amount: 550000, day: 5 })], 0, D);
    expect(batchOf(list, 'b')).toEqual({
      batch_id: 'b',
      records: [
        { kind: 'expense', category_id: 3, amount: 5600, memo: '스타벅스 · 라떼', occurred_at: '2026-12-15T12:10:00+09:00' },
        { kind: 'income', category_id: 1, amount: 35000, memo: null, occurred_at: '2026-12-15T12:10:00+09:00' },
      ],
      fixed: [{ name: '월세', amount: 550000, day: 5 }],
    });
    expect(sumsOf(list)).toEqual({ count: 3, income: 35000, expense: 555600 });
  });
  it('금액 칸은 숫자만 받고, 너무 크면 바꾸지 않는다', () => {
    expect([typedAmount('12,500원', 0), typedAmount('', 5), typedAmount('9999999999999', 7)]).toEqual([12500, 0, 7]);
  });
});

describe('사진', () => {
  it('금액 자리가 칸 안에 들어오고, 사진 밖으로 나가지 않는다', () => {
    const photo = { width: 1170, height: 2360 };
    const v = stripView([0.77, 0.21, 0.95, 0.23], photo, { width: 330, height: 44 });
    expect(v.left).toBeGreaterThanOrEqual(0);
    expect(v.left + 330).toBeLessThanOrEqual(v.width + 0.01);
    expect(0.77 * v.width).toBeGreaterThanOrEqual(v.left);
    expect(0.95 * v.width).toBeLessThanOrEqual(v.left + 330);
    expect(0.21 * v.height).toBeGreaterThanOrEqual(v.top);
    expect(0.23 * v.height).toBeLessThanOrEqual(v.top + 44);
    expect(stripView([0.01, 0, 0.1, 0.02], photo, { width: 330, height: 44 })).toMatchObject({ left: 0, top: 0 });
  });
  it('밀린 금액의 자리를 사진의 실제 줄에 맞춘다 (바로 아래의 잔액 줄이나 옆줄로 가지 않는다)', async () => {
    // 금액(높이 16, 진함)과 그 아래 잔액(높이 13, 회색)이 60px 마다 되풀이되고, 날짜 제목 때문에 한 번 더 벌어진다
    const amounts = [100, 160, 220, 330, 390, 450, 560, 620];
    const [width, height] = [40, 720];
    const data = new Uint8ClampedArray(width * height * 4).fill(255);
    const ink = (top: number, h: number, v: number) => {
      for (let y = top; y < top + h; y++) for (let x = 8; x < 30; x += 3) data.fill(v, (y * width + x) * 4, (y * width + x) * 4 + 3);
    };
    for (const t of amounts) {
      ink(t, 16, 0);
      ink(t + 24, 13, 150);
    }
    const pixels = { data, width, height };
    expect(textLines(pixels)).toHaveLength(16);
    const drift = [0, 2, 3, 22, 20, 24, 38, 36]; // 잰 것과 같은 모양: 날짜 제목을 지날 때마다 더 밀린다
    const rows = amounts.map((t, i) => row({ box: [0.7, (t + drift[i]!) / height, 0.95, (t + drift[i]! + 16) / height] }));
    const top = async (list: ScanRow[]) => (await alignBoxes(list, async () => pixels)).rows.map((r) => r.box && Math.round(r.box[1] * height));
    const gaps = async (list: ScanRow[]) => (await alignBoxes(list, async () => pixels)).gaps.map((g) => Math.round(g[0] * height));
    expect(await top(rows)).toEqual(amounts);
    expect(await top(rows.map((r, i) => (i === 3 ? { ...r, box: null } : r)))).toEqual(amounts.map((t, i) => (i === 3 ? null : t)));
    // 줄이 나뉘지 않는 사진(기울어진 사진)이나 한 줄짜리는 알려 준 자리 그대로
    const solid = { data: new Uint8ClampedArray(width * height * 4).map((_, i) => (i % 8 < 4 ? 0 : 255)), width, height };
    expect(await alignBoxes(rows, async () => solid)).toEqual({ rows, gaps: [] });
    expect(await alignBoxes(rows.slice(0, 1), async () => pixels)).toEqual({ rows: rows.slice(0, 1), gaps: [] });
    // 빠뜨린 거래의 자리: 모두 읽었으면 없고(잔액 줄은 걸리지 않는다), 가운데나 맨 아래를 빠뜨렸으면 그 자리
    expect(await gaps(rows)).toEqual([]);
    expect(await gaps(rows.filter((_, i) => i !== 4))).toEqual([390]);
    expect(await gaps(rows.slice(0, 7))).toEqual([620]);
  });
  it('다시 읽을 줄: 윗줄의 금액 아래부터 그 금액 조금 아래까지 (날짜·이름이 들어온다)', () => {
    const boxes: Array<[number, number]> = [[0.38, 0.4], [0.55, 0.57], [0.72, 0.74]];
    const [top, bottom] = rowBand(boxes, [0.895, 0.915]);
    expect(top).toBeGreaterThan(0.74);
    expect(top).toBeLessThan(0.8);
    expect(bottom).toBeGreaterThan(0.93);
    expect(bottom).toBeLessThan(0.97);
    expect(rowBand(boxes.slice(1), [0.38, 0.4])[1]).toBeLessThan(0.5); // 아랫줄까지 들어가지 않는다
  });
  it('다시 읽은 금액은 넣되 늘 확인을 받고, 사용자가 고치거나 지운 줄은 건드리지 않는다', () => {
    const list = draftsOf([row({ title: '김민수', time: '19:18', box: [0.7, 0.5, 0.9, 0.52] }), row({ title: '쿠팡', amount: null, sure: false, time: '17:05', category_id: null, box: [0.7, 0.9, 0.9, 0.92] })], 0, D);
    const read = { ...draftsOf([row({ title: '쿠팡', amount: 24680, sure: true, time: '17:05', category_id: 7, box: [0.7, 0.9, 0.9, 0.92] })], 0, D)[0]!, key: '0-1' };
    const again = { draft: read, closeUp: 'blob:x', missed: false };
    expect(applyReread(list, again)[1]).toMatchObject({ amount: 24680, sure: false, categoryId: 7, closeUp: 'blob:x', out: null });
    expect(applyReread(list, { ...again, draft: { ...read, out: 'duplicate' } })[1]!.out).toBe('duplicate');
    expect(applyReread([list[0]!, { ...list[1]!, amount: 9000, sure: true }], again)[1]).toMatchObject({ amount: 9000, sure: true });
    expect(applyReread(list.slice(0, 1), again)).toHaveLength(1); // 그 사이 지운 줄
    // 빠뜨린 자리에서 찾은 것은 새 줄로, 이미 있는 줄을 또 읽은 것이면 넣지 않는다
    const missed = { draft: { ...read, key: '0-g0' }, closeUp: 'blob:y', missed: true };
    expect(applyReread(list.slice(0, 1), missed).map((d) => [d.name, d.amount, d.sure])).toEqual([['김민수', 5600, true], ['쿠팡', 24680, false]]);
    expect(applyReread(list, missed)[1]).toMatchObject({ key: '0-1', amount: 24680, sure: false, closeUp: 'blob:y' }); // 금액도 자리도 못 적은 줄을 채운다
    const done = [list[0]!, { ...list[1]!, amount: 24680, sure: true }];
    expect(applyReread(done, missed)).toEqual(done);
    // 잘라 낸 사진에 시각이 안 들어왔어도, 겹친 다른 사진의 줄이어도 같은 거래면 또 넣지 않는다
    const untimed = { ...missed, draft: { ...missed.draft, time: '12:00', timed: false } };
    expect(applyReread(done, untimed)).toEqual(done);
    const inOther = done.map((d) => ({ ...d, photo: 1 }));
    expect(applyReread(inOther, missed)).toEqual(inOther);
    // 같은 가게·같은 금액이라도 시각이 다르면 다른 거래다
    expect(applyReread([list[0]!, { ...done[1]!, time: '09:10' }], missed)).toHaveLength(3);
    expect(applyReread(list, { ...missed, draft: { ...missed.draft, name: '', amount: 0 } })).toEqual(list);
  });
  it('다시 읽은 결과에서 그 줄을 고른다', () => {
    const want = { name: '쿠팡', time: '17:05', timed: true };
    const other = row({ title: '김민수', time: '19:18' });
    expect(pickReread([other, row({ title: '쿠팡', time: null })], want)?.title).toBe('쿠팡');
    expect(pickReread([other, row({ title: '구팡', time: '17:05' })], want)?.title).toBe('구팡');
    expect(pickReread([other], want)).toBe(other);
    expect(pickReread([], want)).toBeNull();
  });
  it('이어 붙인 긴 화면 캡처만 나누고, 조각끼리 겹치며 빠진 곳이 없다', () => {
    expect(tallSlices(1170, 2532)).toEqual([[0, 2532]]);
    const s = tallSlices(1170, 9000);
    expect(s[0]![0]).toBe(0);
    expect(s.at(-1)![1]).toBe(9000);
    for (let i = 1; i < s.length; i++) expect(s[i - 1]![1] - s[i]![0]).toBeGreaterThanOrEqual(340);
    for (const [a, b] of s) expect(b - a).toBeLessThanOrEqual(1170 * 2 + 1);
  });
});
