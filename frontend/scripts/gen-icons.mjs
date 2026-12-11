// PWA 아이콘 PNG 생성 (외부 라이브러리 없이 zlib 으로 PNG 인코딩)
//   node scripts/gen-icons.mjs
// 그림은 public/icons/icon.svg 와 같다: 왼쪽 초록(짠) 위의 동전, 오른쪽 주황(핏) 위의 비스듬한 아령.
import fs from 'node:fs';
import path from 'node:path';
import zlib from 'node:zlib';

const OUT = path.resolve(import.meta.dirname, '../public/icons');
const MONEY = [31, 160, 107];
const FIT = [240, 122, 43];
const INK = [26, 29, 33];

const clamp = (v) => Math.max(0, Math.min(1, v));
/** 둥근 사각형까지의 부호 있는 거리 (안쪽이 음수) */
function sdRoundRect(x, y, cx, cy, hw, hh, r) {
  const dx = Math.abs(x - cx) - (hw - r);
  const dy = Math.abs(y - cy) - (hh - r);
  return Math.hypot(Math.max(dx, 0), Math.max(dy, 0)) + Math.min(Math.max(dx, dy), 0) - r;
}

function render(size, { maskable = false } = {}) {
  const px = Buffer.alloc(size * size * 4);
  const s = size / 512;
  const k = maskable ? 0.72 : 1; // maskable: 안전 영역 안에 그림
  const tr = (v) => (v - 256) * k + 256;

  const blend = (i, c, a) => {
    for (let j = 0; j < 3; j++) px[i + j] = Math.round(px[i + j] * (1 - a) + c[j] * a);
    px[i + 3] = Math.max(px[i + 3], Math.round(a * 255));
  };

  for (let y = 0; y < size; y++) {
    for (let x = 0; x < size; x++) {
      const i = (y * size + x) * 4;
      // 512 좌표계로
      const X = (x + 0.5) / s;
      const Y = (y + 0.5) / s;
      const bg = X < 256 ? MONEY : FIT;
      const edge = 1 / s; // 1px 폭의 가장자리 다듬기
      if (maskable) blend(i, bg, 1);
      else blend(i, bg, clamp(-sdRoundRect(X, Y, 256, 256, 256, 256, 112) / edge + 0.5));

      // 동전: 반지름 60, 선 굵기 28
      const ring = Math.abs(Math.hypot(X - tr(134), Y - tr(256)) - 60 * k) - 14 * k;
      blend(i, INK, clamp(-ring / edge + 0.5));
      // 아령: 중심(378,256)에서 -45도 기울임 → 점을 +45도 돌려 아령 기준 좌표로 본다
      const dx = (X - tr(378)) / k;
      const dy = (Y - tr(256)) / k;
      const u = (dx - dy) * Math.SQRT1_2;
      const v = (dx + dy) * Math.SQRT1_2;
      const dumbbell = Math.min(
        sdRoundRect(u, v, 0, 0, 48, 13, 0), // 손잡이
        sdRoundRect(u, v, -58, 0, 14, 56, 8), // 안쪽 원판
        sdRoundRect(u, v, 58, 0, 14, 56, 8),
        sdRoundRect(u, v, -81, 0, 11, 34, 6), // 바깥 원판
        sdRoundRect(u, v, 81, 0, 11, 34, 6),
      );
      blend(i, INK, clamp((-dumbbell * k) / edge + 0.5));
    }
  }
  return px;
}

function png(size, rgba) {
  const rows = Buffer.alloc((size * 4 + 1) * size);
  for (let y = 0; y < size; y++) {
    rows[y * (size * 4 + 1)] = 0;
    rgba.copy(rows, y * (size * 4 + 1) + 1, y * size * 4, (y + 1) * size * 4);
  }
  const chunk = (type, data) => {
    const len = Buffer.alloc(4);
    len.writeUInt32BE(data.length);
    const td = Buffer.concat([Buffer.from(type, 'ascii'), data]);
    const crc = Buffer.alloc(4);
    crc.writeUInt32BE(zlib.crc32(td) >>> 0);
    return Buffer.concat([len, td, crc]);
  };
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(size, 0);
  ihdr.writeUInt32BE(size, 4);
  ihdr[8] = 8; // bit depth
  ihdr[9] = 6; // RGBA
  return Buffer.concat([
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    chunk('IHDR', ihdr),
    chunk('IDAT', zlib.deflateSync(rows, { level: 9 })),
    chunk('IEND', Buffer.alloc(0)),
  ]);
}

fs.mkdirSync(OUT, { recursive: true });
for (const [name, size, opts] of [
  ['icon-192.png', 192, {}],
  ['icon-512.png', 512, {}],
  ['icon-maskable-512.png', 512, { maskable: true }],
  ['apple-touch-icon.png', 180, { maskable: true }],
]) {
  fs.writeFileSync(path.join(OUT, name), png(size, render(size, opts)));
  console.log('wrote', name);
}
