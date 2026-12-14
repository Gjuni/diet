// PWA 아이콘 PNG 생성: scripts/icon-source.png (정사각형 원본 그림) → public/icons/*.png
//   node scripts/gen-icons.mjs
// 그림을 고칠 때는 scripts/icon-source.svg 를 고치고 1024×1024 PNG 로 내보내 icon-source.png 를 바꾼다. 예:
//   chrome --headless --screenshot=icon-source.png --window-size=1024,1024 icon-source.svg
// 아이콘을 바꾼 뒤에는 public/sw.js 의 CACHE 이름을 올린다 (아이콘은 캐시를 먼저 쓰기 때문에, 올리지 않으면 예전 그림이 남는다).
// 외부 라이브러리 없이 zlib 만으로 PNG 를 읽고 쓴다. 원본은 8비트 RGB/RGBA, 인터레이스 없는 PNG 여야 한다.
// 원본을 바꾸려면 icon-source.png 를 교체하고 다시 실행한다 (512px 이상이면 큰 아이콘이 더 선명하다).
import fs from 'node:fs';
import path from 'node:path';
import zlib from 'node:zlib';

const SRC = path.resolve(import.meta.dirname, 'icon-source.png');
const OUT = path.resolve(import.meta.dirname, '../public/icons');

// -----------------------------------------------------------------------------
// PNG 읽기 → RGBA
// -----------------------------------------------------------------------------
function decodePng(buf) {
  if (buf.readUInt32BE(0) !== 0x89504e47) throw new Error('PNG 파일이 아닙니다.');
  let pos = 8;
  let width = 0;
  let height = 0;
  let depth = 0;
  let colorType = 0;
  let interlace = 0;
  const idat = [];
  while (pos < buf.length) {
    const len = buf.readUInt32BE(pos);
    const type = buf.toString('ascii', pos + 4, pos + 8);
    const data = buf.subarray(pos + 8, pos + 8 + len);
    if (type === 'IHDR') {
      width = data.readUInt32BE(0);
      height = data.readUInt32BE(4);
      depth = data[8];
      colorType = data[9];
      interlace = data[12];
    } else if (type === 'IDAT') idat.push(data);
    else if (type === 'IEND') break;
    pos += 12 + len;
  }
  if (depth !== 8 || (colorType !== 2 && colorType !== 6) || interlace !== 0) {
    throw new Error(`지원하지 않는 PNG 형식입니다 (bitDepth=${depth}, colorType=${colorType}, interlace=${interlace}). 8비트 RGB/RGBA 로 저장해 주세요.`);
  }
  const bpp = colorType === 6 ? 4 : 3;
  const stride = width * bpp;
  const raw = zlib.inflateSync(Buffer.concat(idat));
  const px = Buffer.alloc(stride * height);
  for (let y = 0; y < height; y++) {
    const filter = raw[y * (stride + 1)];
    const line = raw.subarray(y * (stride + 1) + 1, (y + 1) * (stride + 1));
    for (let x = 0; x < stride; x++) {
      const a = x >= bpp ? px[y * stride + x - bpp] : 0; // 왼쪽
      const b = y > 0 ? px[(y - 1) * stride + x] : 0; // 위
      const c = x >= bpp && y > 0 ? px[(y - 1) * stride + x - bpp] : 0; // 왼쪽 위
      let pred = 0;
      if (filter === 1) pred = a;
      else if (filter === 2) pred = b;
      else if (filter === 3) pred = (a + b) >> 1;
      else if (filter === 4) {
        const p = a + b - c;
        const pa = Math.abs(p - a);
        const pb = Math.abs(p - b);
        const pc = Math.abs(p - c);
        pred = pa <= pb && pa <= pc ? a : pb <= pc ? b : c;
      }
      px[y * stride + x] = (line[x] + pred) & 0xff;
    }
  }
  const rgba = Buffer.alloc(width * height * 4);
  for (let i = 0; i < width * height; i++) {
    rgba[i * 4] = px[i * bpp];
    rgba[i * 4 + 1] = px[i * bpp + 1];
    rgba[i * 4 + 2] = px[i * bpp + 2];
    rgba[i * 4 + 3] = bpp === 4 ? px[i * bpp + 3] : 255;
  }
  return { width, height, rgba };
}

// -----------------------------------------------------------------------------
// 크기 바꾸기 (Lanczos-3). 그림 밖을 가리키면 가장자리 색을 이어 쓴다.
// -----------------------------------------------------------------------------
const lanczos = (x) => {
  if (x === 0) return 1;
  if (Math.abs(x) >= 3) return 0;
  const px = Math.PI * x;
  return (3 * Math.sin(px) * Math.sin(px / 3)) / (px * px);
};

/**
 * @param src   decodePng 결과
 * @param size  결과 한 변(px)
 * @param zoom  그림을 결과 안에서 얼마나 크게 놓을지 (1 = 꽉 채움, 0.8 = 가운데 80% 에 놓고 둘레는 가장자리 색)
 */
function resample(src, size, zoom = 1) {
  const out = Buffer.alloc(size * size * 4);
  const step = src.width / (size * zoom); // 결과 1px 이 원본 몇 px 인지
  const spread = Math.max(1, step); // 줄일 때는 그만큼 넓게 평균한다
  const clampX = (v) => Math.max(0, Math.min(src.width - 1, v));
  const clampY = (v) => Math.max(0, Math.min(src.height - 1, v));
  for (let y = 0; y < size; y++) {
    const v = ((y + 0.5) / size - 0.5) / zoom * src.height + src.height / 2 - 0.5;
    for (let x = 0; x < size; x++) {
      const u = ((x + 0.5) / size - 0.5) / zoom * src.width + src.width / 2 - 0.5;
      const acc = [0, 0, 0, 0];
      let wsum = 0;
      const x0 = Math.floor(u - 3 * spread) + 1;
      const x1 = Math.floor(u + 3 * spread);
      const y0 = Math.floor(v - 3 * spread) + 1;
      const y1 = Math.floor(v + 3 * spread);
      for (let sy = y0; sy <= y1; sy++) {
        const wy = lanczos((sy - v) / spread);
        if (wy === 0) continue;
        const row = clampY(sy) * src.width;
        for (let sx = x0; sx <= x1; sx++) {
          const w = wy * lanczos((sx - u) / spread);
          if (w === 0) continue;
          const i = (row + clampX(sx)) * 4;
          acc[0] += src.rgba[i] * w;
          acc[1] += src.rgba[i + 1] * w;
          acc[2] += src.rgba[i + 2] * w;
          acc[3] += src.rgba[i + 3] * w;
          wsum += w;
        }
      }
      const o = (y * size + x) * 4;
      for (let c = 0; c < 4; c++) out[o + c] = Math.max(0, Math.min(255, Math.round(acc[c] / wsum)));
    }
  }
  return out;
}

/**
 * maskable 아이콘: 그림을 가운데 zoom 비율로 놓고, 둘레는 그림의 배경색(네 귀퉁이 색을 이은 그라데이션)으로 채운다.
 * 그림 가장자리에 걸친 물체가 뚝 잘려 보이지 않도록 가장자리는 배경으로 부드럽게 녹인다.
 */
function maskable(src, size, zoom) {
  const img = resample(src, size, zoom);
  const corner = (cx, cy) => {
    const n = Math.max(2, Math.round(src.width * 0.03));
    const sum = [0, 0, 0];
    for (let y = 0; y < n; y++) {
      for (let x = 0; x < n; x++) {
        const i = ((cy ? src.height - 1 - y : y) * src.width + (cx ? src.width - 1 - x : x)) * 4;
        for (let c = 0; c < 3; c++) sum[c] += src.rgba[i + c];
      }
    }
    return sum.map((v) => v / (n * n));
  };
  const [tl, tr, bl, br] = [corner(0, 0), corner(1, 0), corner(0, 1), corner(1, 1)];
  const feather = 0.06; // 그림 한 변의 6% 구간에서 배경으로 녹인다
  for (let y = 0; y < size; y++) {
    const fy = (y + 0.5) / size;
    for (let x = 0; x < size; x++) {
      const fx = (x + 0.5) / size;
      // 그림 안에서의 위치 (0~1). 범위를 벗어나면 그림 밖(둘레)이다.
      const ix = (fx - 0.5) / zoom + 0.5;
      const iy = (fy - 0.5) / zoom + 0.5;
      const inside = Math.min(ix, 1 - ix, iy, 1 - iy);
      const t = Math.max(0, Math.min(1, inside / feather));
      const a = t * t * (3 - 2 * t);
      // 배경: 그림 좌표 기준으로 귀퉁이 색을 잇는다 (그림 밖은 가장 가까운 가장자리 색)
      const bx = Math.max(0, Math.min(1, ix));
      const by = Math.max(0, Math.min(1, iy));
      const o = (y * size + x) * 4;
      for (let c = 0; c < 3; c++) {
        const bg = (tl[c] * (1 - bx) + tr[c] * bx) * (1 - by) + (bl[c] * (1 - bx) + br[c] * bx) * by;
        img[o + c] = Math.round(bg * (1 - a) + img[o + c] * a);
      }
      img[o + 3] = 255;
    }
  }
  return img;
}

/** 모서리를 둥글게 (투명). 브라우저 탭·바탕 화면에 그대로 보이는 아이콘용 */
function roundCorners(rgba, size, radius) {
  const half = size / 2;
  for (let y = 0; y < size; y++) {
    for (let x = 0; x < size; x++) {
      const dx = Math.abs(x + 0.5 - half) - (half - radius);
      const dy = Math.abs(y + 0.5 - half) - (half - radius);
      const d = Math.hypot(Math.max(dx, 0), Math.max(dy, 0)) + Math.min(Math.max(dx, dy), 0) - radius;
      const a = Math.max(0, Math.min(1, 0.5 - d));
      const i = (y * size + x) * 4 + 3;
      rgba[i] = Math.round(rgba[i] * a);
    }
  }
  return rgba;
}

// -----------------------------------------------------------------------------
// PNG 쓰기
// -----------------------------------------------------------------------------
function encodePng(size, rgba) {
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

const src = decodePng(fs.readFileSync(SRC));
if (src.width !== src.height) throw new Error(`원본 그림은 정사각형이어야 합니다 (${src.width}x${src.height}).`);
if (src.width < 512) console.warn(`원본이 ${src.width}px 라서 512px 아이콘은 확대되어 조금 흐릴 수 있어요.`);

fs.mkdirSync(OUT, { recursive: true });
for (const [name, size, kind] of [
  ['icon-192.png', 192, 'rounded'],
  ['icon-512.png', 512, 'rounded'],
  // maskable: 기기가 원·둥근 사각형으로 잘라 쓴다. 그림을 가운데 80% 안에 둔다.
  ['icon-maskable-512.png', 512, 'maskable'],
  // iOS 홈 화면: 기기가 모서리를 깎으므로 투명 없이 꽉 채운다.
  ['apple-touch-icon.png', 180, 'full'],
]) {
  const rgba = kind === 'maskable' ? maskable(src, size, 0.8) : resample(src, size);
  if (kind === 'rounded') roundCorners(rgba, size, size * 0.22);
  fs.writeFileSync(path.join(OUT, name), encodePng(size, rgba));
  console.log('wrote', name);
}
