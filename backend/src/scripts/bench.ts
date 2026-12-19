import fs from 'node:fs';
import path from 'node:path';
import { BACKEND_ROOT, config } from '../config.js';
import { detectImageMime } from '../lib/image.js';
import { itemNutrition } from '../lib/nutrition.js';
import type { AnalysisImage, AnalyzedItem } from '../services/foodAnalysis.js';
import { confirmFoods } from '../services/foodConfirm.js';
import { nameKey } from '../services/foodDb.js';
import { runFoodAnalysis } from '../services/foodPipeline.js';

/**
 * 음식 사진 벤치마크: `npm run bench -- --dir <폴더> [--free] [--mode full|first|decoy] [--limit 40] [--tag 이름]`
 *
 *  정답이 붙은 음식 사진(예: AI Hub "건강관리를 위한 음식 이미지")을 실제 모델로 분석해, 이름을 맞혔는지·없는 음식을 지어냈는지·양이 얼마나 다른지 센다.
 *  지시문이나 규칙을 바꿀 때 돌려서 좋아졌는지 본다. 실제 키(.env)로 AI 를 부르므로 손으로만 실행한다. DB 는 쓰지 않는다.
 *
 *  자료는 저장소 밖에 둔다: 이 저장소는 OneDrive 와 GitHub 에 올라가므로, 폴더가 저장소나 OneDrive 안이면 실행하지 않는다.
 *  결과도 그 폴더의 results/ 에만 쓴다. (사진은 분석 요청으로 AI 에 보내진다 — 보낼 수 있는 자료만 넣는다.)
 *
 *  <폴더>/cases.json: [{ id, image: "사진 경로(폴더 기준)", name: "정답 이름", aliases?: ["같은 음식의 다른 이름"], box?: [왼쪽, 위, 오른쪽, 아래] (0~1), grams?, kcal? }]
 *
 *  --free   유료 모델과 사진 전용 모델을 건너뛰고 기본 모델(Flash Lite)에 바로 묻는다 = 무료로만 돌아갈 때 실제로 답하는 모델. 크레딧과 하루 20번짜리 한도를 쓰지 않는다
 *  --mode   full  = 1~4단계 전부 (기본)
 *           first = 2단계(다시 보기) 없이
 *           decoy = 2단계만: 정답 음식과, 사진에 없는 음식 이름 하나를 함께 주고 정답은 남기고 없는 것은 빼는지 본다
 */
interface Case {
  id: string;
  image: string;
  name: string;
  aliases?: string[];
  box?: [number, number, number, number];
  grams?: number;
  kcal?: number;
}

const arg = (name: string): string | undefined => {
  const i = process.argv.indexOf(`--${name}`);
  return i >= 0 ? process.argv[i + 1] : undefined;
};
const has = (name: string) => process.argv.includes(`--${name}`);
const within = (dir: string, root: string) => {
  const rel = path.relative(root, dir);
  return rel === '' || (rel !== '..' && !rel.startsWith(`..${path.sep}`) && !path.isAbsolute(rel));
};
/** 폴더의 실제 경로: 연결 폴더(junction)·바로가기를 따라간다. 없는 폴더면 적힌 그대로 */
const real = (p: string) => {
  try {
    return fs.realpathSync.native(path.resolve(p));
  } catch {
    return path.resolve(p);
  }
};

/** 자료 폴더가 클라우드에 올라가는 곳이면 멈춘다 */
function localDir(): string {
  if (!arg('dir') && !process.env.FOOD_BENCH_DIR) throw new Error('자료 폴더를 알려 주세요: --dir <폴더> (또는 FOOD_BENCH_DIR)');
  // 실제 경로로 본다: 저장소 안의 폴더로 이어지는 연결 폴더를 다른 곳처럼 적어도 걸러진다
  const dir = real(arg('dir') ?? process.env.FOOD_BENCH_DIR ?? '');
  const synced = [process.env.OneDrive, process.env.OneDriveConsumer, process.env.OneDriveCommercial].filter((r): r is string => !!r);
  if (within(dir, real(path.resolve(BACKEND_ROOT, '..'))) || synced.some((r) => within(dir, real(r))) || /onedrive|dropbox|google ?drive|icloud/i.test(dir)) {
    throw new Error(`${dir} 은 저장소나 클라우드에 올라가는 폴더입니다. 벤치마크 자료는 그 밖의 폴더에 두세요.`);
  }
  if (!fs.existsSync(path.join(dir, 'cases.json'))) throw new Error(`${path.join(dir, 'cases.json')} 이 없습니다.`);
  return dir;
}

const FREE = has('free');
/** 무료로만: 유료 모델 없음, 사진 전용 모델 없음(하루 20번 한도를 벤치마크로 쓰지 않는다) */
const AI = FREE ? { paid: [], photoRoutes: [] } : {};

/** 이름이 같은 음식인가: 같다 / 한쪽이 다른 쪽을 품는다 (돌솥비빔밥 ⊃ 비빔밥) / 다르다 */
function nameMatch(got: string, c: Case): 'same' | 'part' | 'no' {
  const g = nameKey(got);
  const wants = [c.name, ...(c.aliases ?? [])].map(nameKey).filter((k) => k.length >= 2);
  if (wants.some((w) => w === g)) return 'same';
  return g.length >= 2 && wants.some((w) => w.includes(g) || g.includes(w)) ? 'part' : 'no';
}
const genericOf = (item: AnalyzedItem) => String((item.ai_raw as { generic_name?: unknown }).generic_name ?? '');
const gramsOf = (item: AnalyzedItem) => item.estimated_grams ?? (item.serving?.grams ? item.serving.grams * item.serving.count : null);
const median = (list: number[]) => {
  const s = [...list].sort((a, b) => a - b);
  return s.length === 0 ? NaN : s.length % 2 ? s[(s.length - 1) / 2]! : (s[s.length / 2 - 1]! + s[s.length / 2]!) / 2;
};
const pct = (n: number, d: number) => (d ? `${((n / d) * 100).toFixed(0)}%` : '-');

function load(dir: string, c: Case): AnalysisImage {
  const data = fs.readFileSync(path.join(dir, c.image));
  const mimeType = detectImageMime(data);
  if (!mimeType) throw new Error(`이미지가 아닙니다: ${c.image}`);
  return { data, mimeType };
}

async function analyse(dir: string, c: Case, confirm: boolean) {
  const run = await runFoodAnalysis([load(dir, c)], { ...AI, confirm, deadlineMs: config.gemini.timeoutMs });
  const items = run.result?.items ?? [];
  // 정답과 이름이 맞는 항목 (이름 → 흔한 이름 순으로, 가장 잘 맞는 것)
  const rank = { same: 2, part: 1, no: 0 } as const;
  const scored = items.map((item) => ({ item, by: Math.max(rank[nameMatch(item.name, c)], rank[nameMatch(genericOf(item), c)]) }));
  const best = [...scored].sort((a, b) => b.by - a.by)[0];
  const hit = best && best.by > 0 ? best : null;
  return {
    id: c.id,
    want: c.name,
    ok: !!run.result,
    error: run.errorCode,
    model: run.model,
    ms: run.latencyMs,
    attempts: run.attempts,
    match: hit ? (hit.by === 2 ? 'same' : 'part') : 'no',
    extra: items.length - (hit ? 1 : 0),
    grams: hit ? gramsOf(hit.item) : null,
    kcal: hit?.item.nutrition?.kcal ?? null,
    items: items.map((i) => ({
      name: i.name,
      generic: genericOf(i),
      grams: gramsOf(i),
      kcal: i.nutrition?.kcal ?? null,
      kcal100: i.per_100g.kcal ?? Math.round(itemNutrition(100, i.per_100g)!.kcal * 10) / 10,
      confidence: i.grams_confidence,
      source: i.official ? `official:${i.official.brand}` : i.db ? `${i.db.matched}:${i.db.name}` : 'ai',
      left: i.ai_raw.left ?? null,
      first_grams: i.ai_raw.estimated_grams ?? null,
      confirm: i.ai_raw.confirm ?? null,
    })),
  };
}

/** 2단계만: 정답 음식(있다)과 다른 사진의 음식 이름(없다)을 함께 주고 판정을 본다 */
async function decoy(dir: string, c: Case, other: Case) {
  const stub = (name: string, where: number[] | null): AnalyzedItem => ({
    name,
    category: '기타',
    amount_unit: 'g',
    estimated_grams: 200,
    grams_confidence: 'medium',
    per_100g: { carbs: 10, protein: 5, fat: 5 },
    serving: null,
    macros_estimated: false,
    note: null,
    from_label: false,
    label: null,
    db: null,
    nutrition: null,
    verify: null,
    ai_raw: { name, where, left: 'full' },
  });
  // 없는 음식은 사진 구석에 있다고 알려 준다
  const items = [stub(c.name, c.box ?? null), stub(other.name, [0.72, 0.72, 0.98, 0.98])];
  const usage = { attempts: 0, tokensIn: null, tokensOut: null };
  const started = Date.now();
  const out = await confirmFoods([load(dir, c)], items, AI, { remainingMs: 30_000, firstModel: '', run: usage });
  const checked = out.some((i) => i.ai_raw.confirm) || out.length < items.length;
  const left = out.find((i) => i.name === other.name);
  // 없는 음식: 뺐다 / 그 이름은 아니라고 했다(다른 음식이 그 자리에 있다) / 그 음식이 있다고 했다
  const fake = !left ? 'dropped' : (left.ai_raw.confirm as { same?: boolean | null } | undefined)?.same === false ? 'renamed' : 'accepted';
  return { id: c.id, want: c.name, decoy: other.name, checked, ms: Date.now() - started, kept_true: out.some((i) => i.name === c.name), fake };
}

async function main() {
  const dir = localDir();
  const mode = (arg('mode') ?? 'full') as 'full' | 'first' | 'decoy';
  const all = JSON.parse(fs.readFileSync(path.join(dir, 'cases.json'), 'utf8')) as Case[];
  const cases = all.slice(0, Number(arg('limit') ?? all.length));
  console.log(`사진 ${cases.length}장 · ${FREE ? '무료 Gemini(기본 모델)만' : '설정대로(유료 먼저)'} · ${mode}`);
  const rows: Array<Record<string, unknown>> = [];
  for (const [n, c] of cases.entries()) {
    try {
      // 없는 음식의 이름: 이름이 겹치지 않는 다른 사진의 정답
      const other = cases.find((o, k) => k > n && nameMatch(o.name, c) === 'no') ?? cases.find((o) => nameMatch(o.name, c) === 'no');
      const row = mode === 'decoy' ? (other ? await decoy(dir, c, other) : null) : await analyse(dir, c, mode === 'full');
      if (!row) continue;
      rows.push(row);
      const r = row as Record<string, unknown>;
      console.log(
        mode === 'decoy'
          ? `${n + 1}. ${c.name}: ${r.checked ? `정답 ${r.kept_true ? '남김' : '뺌 ✗'} · 없는 "${r.decoy}" ${r.fake === 'dropped' ? '뺌' : r.fake === 'renamed' ? '그 음식은 아니라고 함' : '있다고 함 ✗'}` : '확인 못 함'} (${((r.ms as number) / 1000).toFixed(1)}초)`
          : `${n + 1}. ${c.name}: ${r.ok ? `${r.match === 'no' ? '✗' : r.match === 'part' ? '△' : '✓'} ${(r.items as Array<{ name: string; grams: number | null }>).map((i) => `${i.name} ${i.grams ?? '-'}g`).join(' | ') || '(없음)'}` : `실패 ${r.error}`} (${((r.ms as number) / 1000).toFixed(1)}초, ${r.model})`,
      );
    } catch (err) {
      console.log(`${n + 1}. ${c.name}: 오류 ${(err as Error).message}`);
    }
  }

  const out = path.join(dir, 'results');
  fs.mkdirSync(out, { recursive: true });
  const file = path.join(out, `${arg('tag') ?? mode}-${FREE ? 'free' : 'paid'}-${new Date().toISOString().replace(/[:.]/g, '-')}.json`);
  fs.writeFileSync(file, JSON.stringify({ mode, free: FREE, at: new Date().toISOString(), rows }, null, 1));

  console.log('');
  if (mode === 'decoy') {
    const checked = rows.filter((r) => r.checked);
    console.log(`확인한 사진 ${checked.length}/${rows.length}`);
    console.log(`있는 음식을 남김 ${pct(checked.filter((r) => r.kept_true).length, checked.length)} · 없는 음식: 뺌 ${pct(checked.filter((r) => r.fake === 'dropped').length, checked.length)}, 그 음식은 아니라고 함 ${pct(checked.filter((r) => r.fake === 'renamed').length, checked.length)}, 있다고 함 ${pct(checked.filter((r) => r.fake === 'accepted').length, checked.length)}`);
  } else {
    const done = rows.filter((r) => r.ok);
    const same = done.filter((r) => r.match === 'same').length;
    const part = done.filter((r) => r.match === 'part').length;
    console.log(`분석 성공 ${done.length}/${rows.length}`);
    console.log(`이름: 같음 ${pct(same, done.length)} · 품음 ${pct(part, done.length)} · 다름 ${pct(done.length - same - part, done.length)}`);
    console.log(`정답 말고 더 나온 음식: 사진당 ${(done.reduce((s, r) => s + (r.extra as number), 0) / (done.length || 1)).toFixed(2)}개 (하나라도 나온 사진 ${pct(done.filter((r) => (r.extra as number) > 0).length, done.length)})`);
    const withGrams = done.flatMap((r) => (typeof r.grams === 'number' && cases.find((c) => c.id === r.id)?.grams ? [Math.abs(r.grams / cases.find((c) => c.id === r.id)!.grams! - 1) * 100] : []));
    if (withGrams.length > 0) console.log(`양(g) 오차의 가운데 값 ${median(withGrams).toFixed(0)}% (${withGrams.length}장)`);
    console.log(`걸린 시간의 가운데 값 ${(median(done.map((r) => r.ms as number)) / 1000).toFixed(1)}초`);
  }
  console.log(`결과: ${file}`);
}

main().then(
  () => process.exit(0),
  (err: Error) => {
    console.error(err.message);
    process.exit(1);
  },
);
