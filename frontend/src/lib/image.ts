import { IMAGE_MAX_EDGE, IMAGE_QUALITY } from './constants';

/**
 * 이미지 리사이즈 (전송 전 클라이언트에서): 긴 변 1280px, JPEG 0.8
 *  - 결과 Blob 은 메모리에만 있다. 기기 저장소(갤러리/다운로드/IndexedDB)에 쓰지 않는다.
 */
/** 원본에서 잘라 낼 영역 (원본 픽셀) */
interface Region {
  x: number;
  y: number;
  width: number;
  height: number;
}

/** 잘라 낸 영역이 작을 때 키우는 최대 배율 (글자가 몇 픽셀뿐이면 키워 보내야 읽는다. 없는 화질이 생기지는 않는다) */
const MAX_CROP_UPSCALE = 4;

function drawToJpeg(src: CanvasImageSource, width: number, height: number, region?: Region, maxEdge = IMAGE_MAX_EDGE): Promise<Blob> {
  const from = region ?? { x: 0, y: 0, width, height };
  // 전체 사진은 줄이기만 한다. 잘라 낸 영역은 긴 변을 1280px 에 맞춘다 (작으면 키운다)
  const scale = Math.min(region ? MAX_CROP_UPSCALE : 1, maxEdge / Math.max(from.width, from.height));
  const w = Math.max(1, Math.round(from.width * scale));
  const h = Math.max(1, Math.round(from.height * scale));
  const canvas = document.createElement('canvas');
  canvas.width = w;
  canvas.height = h;
  const ctx = canvas.getContext('2d');
  if (!ctx) return Promise.reject(new Error('canvas 를 사용할 수 없습니다.'));
  ctx.imageSmoothingQuality = 'high';
  ctx.drawImage(src, from.x, from.y, from.width, from.height, 0, 0, w, h);
  return new Promise((resolve, reject) => {
    canvas.toBlob(
      (blob) => {
        // 캔버스 메모리 해제
        canvas.width = 0;
        canvas.height = 0;
        if (blob) resolve(blob);
        else reject(new Error('이미지를 변환하지 못했습니다.'));
      },
      'image/jpeg',
      IMAGE_QUALITY,
    );
  });
}

function loadImageElement(file: Blob): Promise<HTMLImageElement> {
  return new Promise((resolve, reject) => {
    const url = URL.createObjectURL(file);
    const img = new Image();
    img.onload = () => {
      URL.revokeObjectURL(url);
      resolve(img);
    };
    img.onerror = () => {
      URL.revokeObjectURL(url);
      reject(new Error('이미지를 읽을 수 없습니다.'));
    };
    img.src = url;
  });
}

/** 앨범에서 고른 파일 → 리사이즈된 JPEG (EXIF 회전 반영) */
export async function resizeFile(file: Blob): Promise<Blob> {
  try {
    const bitmap = await createImageBitmap(file, { imageOrientation: 'from-image' });
    try {
      return await drawToJpeg(bitmap, bitmap.width, bitmap.height);
    } finally {
      bitmap.close();
    }
  } catch {
    const img = await loadImageElement(file);
    return drawToJpeg(img, img.naturalWidth, img.naturalHeight);
  }
}

/** 표 영역 둘레에 두는 여백 (사진 대비 비율) */
const CROP_MARGIN = 0.05;

/** 사진 대비 0~1 좌표 [왼쪽, 위, 오른쪽, 아래] → 여백을 더한 원본 픽셀 영역 */
export function cropRegion(bbox: readonly number[], width: number, height: number): Region {
  const [x0, y0, x1, y1] = bbox as [number, number, number, number];
  const left = Math.max(0, x0 - CROP_MARGIN);
  const top = Math.max(0, y0 - CROP_MARGIN);
  const right = Math.min(1, x1 + CROP_MARGIN);
  const bottom = Math.min(1, y1 + CROP_MARGIN);
  const x = Math.round(left * width);
  const y = Math.round(top * height);
  return { x, y, width: Math.max(1, Math.round(right * width) - x), height: Math.max(1, Math.round(bottom * height) - y) };
}

/**
 * 원본 사진에서 표 영역만 잘라 낸 JPEG (긴 변 1280px 로 맞춘다). 작은 글자를 다시 읽을 때 쓴다.
 * 줄여 보낸 사진이 아니라 원본에서 자르므로 글자가 선명해진다. 결과는 메모리에만 있다.
 */
export async function cropFile(file: Blob, bbox: readonly number[]): Promise<Blob> {
  try {
    const bitmap = await createImageBitmap(file, { imageOrientation: 'from-image' });
    try {
      return await drawToJpeg(bitmap, bitmap.width, bitmap.height, cropRegion(bbox, bitmap.width, bitmap.height));
    } finally {
      bitmap.close();
    }
  } catch {
    const img = await loadImageElement(file);
    return drawToJpeg(img, img.naturalWidth, img.naturalHeight, cropRegion(bbox, img.naturalWidth, img.naturalHeight));
  }
}

/**
 * 카메라 미리보기(video)의 현재 프레임 → JPEG (줄이지 않은 원래 크기). 셔터음 없음, 파일로 저장하지 않음.
 * 보낼 때는 받은 쪽에서 줄이고(resizeFile), 이 원본은 표 영역을 잘라 다시 읽을 때 쓴다.
 */
export function captureVideoFrame(video: HTMLVideoElement): Promise<Blob> {
  return drawToJpeg(video, video.videoWidth, video.videoHeight, undefined, Number.POSITIVE_INFINITY);
}
