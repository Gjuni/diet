import { describe, expect, it } from 'vitest';
import { blurWidth, deepen } from './image';

const W = 640;
const H = 320;
/** 글자 대신 세로획이 늘어선 종이. sigma = 번짐(px), noise = 카메라 잡음 */
function paper({ sigma = 0, noise = 0, ink = 30, sheet = 230, strokes = true } = {}): Uint8ClampedArray {
  let line = Array.from({ length: W }, (_, x): number => (strokes && x > 120 && x < 520 && x % 16 < 6 ? ink : sheet));
  if (sigma > 0) {
    const r = Math.ceil(sigma * 3);
    const k = Array.from({ length: 2 * r + 1 }, (_, i) => Math.exp(-((i - r) ** 2) / (2 * sigma ** 2)));
    const sum = k.reduce((a, b) => a + b);
    line = line.map((_, x) => k.reduce((s, w, i) => s + w * line[Math.min(W - 1, Math.max(0, x + i - r))]!, 0) / sum);
  }
  const out = new Uint8ClampedArray(W * H * 4);
  let seed = 7;
  const random = () => (seed = (seed * 16807) % 2147483647) / 2147483647;
  for (let y = 0; y < H; y++) {
    for (let x = 0; x < W; x++) {
      const v = (y > 96 && y < 224 ? line[x]! : sheet) + (random() + random() - 1) * noise * 2.4;
      out.fill(v, (y * W + x) * 4, (y * W + x) * 4 + 3);
    }
  }
  return out;
}

describe('흐린 글자를 진하게 (deepen)', () => {
  const gray = (...vs: number[]) => Uint8ClampedArray.from(vs.flatMap((v) => [v, v, v, 255]));
  const first = (d: Uint8ClampedArray) => [...d].filter((_, i) => i % 4 === 0);
  it('흰 바탕의 옅은 회색은 눈에 띄게 어두워지고 흰색은 그대로다', () => {
    const d = gray(255, 255, 255, 235, 30);
    deepen(d);
    expect(first(d).slice(0, 3)).toEqual([255, 255, 255]);
    expect(first(d)[3]).toBeLessThan(140);
    expect(first(d)[4]).toBe(0);
    expect(d[3]).toBe(255);
  });
  it('어두운 화면에서는 반대로 옅은 글자가 밝아진다', () => {
    const d = gray(0, 0, 0, 25, 0);
    deepen(d);
    expect(first(d)[0]).toBe(0);
    expect(first(d)[3]).toBeGreaterThan(100);
  });
});

describe('글자가 번진 폭 (blurWidth)', () => {
  it('또렷하면 1px 안팎, 번질수록 커진다', () => {
    const at = (sigma: number) => blurWidth(paper({ sigma }), W, H)!;
    expect(at(0)).toBeLessThan(1.5);
    expect(at(1)).toBeGreaterThan(at(0));
    expect(at(2)).toBeGreaterThan(4);
  });
  it('어두운 화면(검은 바탕에 흰 글자)도 같다', () => {
    expect(blurWidth(paper({ ink: 235, sheet: 25 }), W, H)!).toBeCloseTo(blurWidth(paper(), W, H)!, 0);
  });
  it('카메라 잡음 때문에 흐린 사진이 또렷해 보이지 않는다', () => {
    const soft = blurWidth(paper({ sigma: 2.5, ink: 110, sheet: 150 }), W, H)!;
    expect(blurWidth(paper({ sigma: 2.5, ink: 110, sheet: 150, noise: 3 }), W, H)!).toBeGreaterThan(soft * 0.8);
  });
  it('글자가 없거나 너무 작은 사진은 재지 않는다', () => {
    expect(blurWidth(paper({ strokes: false }), W, H)).toBeNull();
    expect(blurWidth(new Uint8ClampedArray(64 * 32 * 4), 64, 32)).toBeNull();
  });
});
