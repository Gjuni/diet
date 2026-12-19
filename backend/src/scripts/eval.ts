import fs from 'node:fs';
import path from 'node:path';
import { BACKEND_ROOT, config } from '../config.js';
import { detectImageMime } from '../lib/image.js';
import type { AnalysisImage, AnalyzedItem } from '../services/foodAnalysis.js';
import { runFoodAnalysis } from '../services/foodPipeline.js';
import { getLabelVerifier, verifyCloseup, verifyFirstPass } from '../services/verifyLabel.js';

/**
 * 평가 세트 실행: `npm run eval` (일부만: `npm run eval -- 키오스크`, 무료 Gemini 만으로: `npm run eval -- --free`)
 *
 *  eval/cases.json 의 사진을 실제 모델로 분석해, 사람이 적어 둔 정답과 칸 단위로 비교한다.
 *  프롬프트·모델·해상도·후처리를 바꿀 때마다 돌려서 좋아졌는지 나빠졌는지 본다 (단위 테스트는 가짜 응답으로 후처리만 본다).
 *  실제 키(.env)로 Gemini 와 검증 모델을 부르므로 무료 한도를 쓴다 → 손으로만 실행한다. DB 는 쓰지 않는다.
 *
 *  case: { name, images: [파일…], closeup?: 표만 확대한 사진(앱이 잘라 올리는 것을 흉내), items: [정답…], kcal_tolerance_pct? }
 *  정답 항목: { name?, grams?, servings?, serving_name?, kcal, carbs?, protein?, fat? } — 적은 칸만 비교한다.
 *  kcal_tolerance_pct 를 주면(음식 사진) 그 비율 안이면 맞은 것으로 치고, 절대오차율(MAPE)도 낸다.
 */
interface Expected {
  name?: string;
  grams?: number;
  servings?: number;
  serving_name?: string;
  kcal: number;
  carbs?: number;
  protein?: number;
  fat?: number;
}
interface Case {
  name: string;
  images: string[];
  closeup?: string;
  items: Expected[];
  kcal_tolerance_pct?: number;
}

const DIR = path.join(BACKEND_ROOT, 'eval');
const load = (file: string): AnalysisImage => {
  const data = fs.readFileSync(path.join(DIR, 'images', file));
  const mimeType = detectImageMime(data);
  if (!mimeType) throw new Error(`이미지가 아닙니다: ${file}`);
  return { data, mimeType };
};
/** --free: 유료 모델을 건너뛰고 무료 Gemini 만으로 돌린다 (크레딧이 끝난 뒤의 정확도를 본다. 크레딧도 쓰지 않는다) */
const AI = process.argv.includes('--free') ? { paid: [] } : {};
const near = (a: number | null | undefined, b: number, tol: number) => typeof a === 'number' && Math.abs(a - b) <= tol;
const amountOf = (it: AnalyzedItem) => (it.amount_unit === 'serving' ? `${it.serving?.name} × ${it.serving?.count}` : `${it.estimated_grams}g`);

async function runCase(c: Case) {
  const images = c.images.map(load);
  const started = Date.now();
  const run = await runFoodAnalysis(images, { ...AI, deadlineMs: config.gemini.timeoutMs });
  if (!run.result) return { ok: 0, total: 1, lines: [`  분석 실패: ${run.errorCode}`], ms: Date.now() - started, kcalErrors: [] as number[], verify: '-' };
  const first = await verifyFirstPass(run.result, images, { ...AI, remainingMs: 20_000 });
  let items = first.items;
  let closeup = '';
  if (first.pending) {
    closeup = ` · 확대 요청 [${first.pending.bbox.map((v) => v.toFixed(2)).join(', ')}]`;
    if (c.closeup) {
      const r = await verifyCloseup(items[first.pending.item]!, first.pending, load(c.closeup), { ...AI, remainingMs: config.verify.closeupTimeoutMs });
      items = items.map((it, i) => (i === first.pending!.item ? r.item : it));
    }
  }
  const ms = Date.now() - started;

  let ok = 0;
  let total = 1; // 항목 수
  const lines: string[] = [];
  const kcalErrors: number[] = [];
  if (items.length === c.items.length) ok += 1;
  else lines.push(`  ✗ 항목 수: ${items.length} (정답 ${c.items.length})`);
  c.items.forEach((want, i) => {
    const got = items[i];
    const cells: Array<[string, boolean, string]> = [];
    const kcalTol = c.kcal_tolerance_pct ? (want.kcal * c.kcal_tolerance_pct) / 100 : 0.5;
    if (got?.nutrition && want.kcal > 0) kcalErrors.push(Math.abs(got.nutrition.kcal - want.kcal) / want.kcal);
    if (want.name !== undefined) cells.push(['이름', got?.name === want.name, String(got?.name)]);
    if (want.grams !== undefined) cells.push(['g', got?.amount_unit === 'g' && near(got.estimated_grams, want.grams, c.kcal_tolerance_pct ? want.grams * 0.25 : 0.05), got ? amountOf(got) : '-']);
    if (want.servings !== undefined) cells.push(['제공량', got?.amount_unit === 'serving' && got.serving?.count === want.servings && (want.serving_name === undefined || got.serving.name === want.serving_name), got ? amountOf(got) : '-']);
    cells.push(['kcal', near(got?.nutrition?.kcal, want.kcal, kcalTol), String(got?.nutrition?.kcal)]);
    for (const [k, key] of [['carbs', 'carbs_g'], ['protein', 'protein_g'], ['fat', 'fat_g']] as const) {
      if (want[k] !== undefined) cells.push([k, near(got?.nutrition?.[key], want[k]!, 0.15), String(got?.nutrition?.[key])]);
    }
    total += cells.length;
    ok += cells.filter(([, pass]) => pass).length;
    const wrong = cells.filter(([, pass]) => !pass);
    lines.push(`  ${wrong.length === 0 ? '✓' : '✗'} ${want.name ?? `항목 ${i + 1}`}: ${got ? `${amountOf(got)} · ${got.nutrition?.kcal}kcal` : '없음'}${wrong.length ? `  ← 틀린 칸: ${wrong.map(([n, , v]) => `${n}=${v}`).join(', ')}` : ''}`);
  });
  // --raw: AI 가 읽은 값 그대로 (어디서 틀렸는지 볼 때)
  if (process.argv.includes('--raw')) {
    for (const it of run.result.items) if (it.from_label) lines.push(`  읽은 값: ${JSON.stringify(it.ai_raw.label)}`);
  }
  const verify = items.find((it) => it.from_label)?.verify ?? '-';
  return { ok, total, lines, ms, kcalErrors, verify: verify + closeup };
}

async function main() {
  const filter = process.argv.slice(2).filter((a) => !a.startsWith('-'));
  const cases = (JSON.parse(fs.readFileSync(path.join(DIR, 'cases.json'), 'utf8')) as Case[]).filter((c) => filter.length === 0 || filter.some((f) => c.name.includes(f)));
  if (config.gemini.apiKeys.length === 0) throw new Error('GEMINI_API_KEYS 가 없습니다 (.env).');
  const verifier = getLabelVerifier().status();
  console.log(`모델 ${process.argv.includes('--free') ? '무료 Gemini 만' : '설정대로(유료 먼저)'} · 기본 ${config.gemini.model} · 검증 ${verifier.configured ? verifier.model : '없음 (Gemini 만으로)'} · ${cases.length}건\n`);
  let ok = 0;
  let total = 0;
  const errors: number[] = [];
  for (const c of cases) {
    const r = await runCase(c);
    ok += r.ok;
    total += r.total;
    errors.push(...r.kcalErrors);
    console.log(`${r.ok === r.total ? '✓' : '✗'} ${c.name}  (${r.ok}/${r.total}칸, ${(r.ms / 1000).toFixed(1)}초, 검증: ${r.verify})`);
    for (const line of r.lines) console.log(line);
  }
  const mape = errors.length ? (errors.reduce((a, b) => a + b, 0) / errors.length) * 100 : 0;
  console.log(`\n칸 일치율 ${ok}/${total} (${total ? ((ok / total) * 100).toFixed(1) : '0'}%) · kcal 절대오차율 ${mape.toFixed(1)}%`);
  const after = getLabelVerifier().status();
  console.log(`검증 모델 호출 ${after.today.calls}회 (성공 ${after.today.ok}, 실패 ${after.today.failed}) · 방식 ${after.mode}${after.reason ? ` (${after.reason})` : ''}`);
}

main().then(
  () => process.exit(0),
  (err: Error) => {
    console.error(err.message);
    process.exit(1);
  },
);
