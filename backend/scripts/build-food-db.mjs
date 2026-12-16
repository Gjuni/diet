// 음식 영양성분 자료 만들기: 공공데이터포털에서 받은 원본 → backend/data/foods.json
//
//   원본: "전국통합식품영양성분정보(음식)표준데이터" (식품의약품안전처, 공공데이터포털 data.go.kr 15100070)
//   받기:   node scripts/build-food-db.mjs fetch <원본을 둘 폴더>
//   만들기: node scripts/build-food-db.mjs build <원본 폴더>          → data/foods.json 을 다시 쓴다
//
// 원본은 19,000여 줄, 칸 52개다. 여기서 쓰는 것은 음식 이름과 100g당 열량·탄수화물·단백질·지방, 1인분 무게뿐이다.
//  - 탄수화물이나 지방이 비어 있는 줄(프랜차이즈 업체가 일부 값만 낸 메뉴)은 뺀다.
//  - 같은 이름의 줄이 여러 개면 믿을 만한 것부터 고른다: 실제로 분석한 값 > 재료량으로 계산한 값 > 업체가 낸 값.
//    같은 등급이 여러 줄이면 가운데 값(중앙값)을 쓴다.
//  - "재료량으로 계산"한 줄은 질량으로 검산한다: 100g 이면 수분 + 탄수화물 + 단백질 + 지방 + 회분도 100g 이어야 한다.
//    분석한 값은 모두 100g 인데, 계산한 값은 가운데가 64g 이다(재료 일부의 성분이 빠진 채 100g당으로 적혀 있다 → 열량이 25% 낮다).
//    60~140g 이면 합이 100g 이 되게 맞추고, 그 밖이거나 수분이 없으면 쓰지 않는다.
//    (같은 이름의 분석값과 비교한 열량의 가운데 오차: 그대로 30% → 맞춘 뒤 18%, 60g 미만은 맞춰도 42%)
//  - 간편조리세트(밀키트)는 뺀다: 곁들임·소스가 섞인 값이라 같은 이름의 음식과 다르다 (양갈비 스테이크 세트 = 탄수화물 13g).
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const PK = '15100070';
const BASE = 'https://www.data.go.kr';
const OUT = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', 'data', 'foods.json');

/** 자료를 만든 방법별 등급 (작을수록 먼저 쓴다) */
const ORIGIN_RANK = [
  [/가정식.*분석/, 1, '가정식(분석값)'],
  [/외식.*분석/, 2, '외식(분석값)'],
  [/외식.*재료량/, 3, '외식(재료량으로 계산)'],
  [/산업체급식/, 4, '급식(재료량으로 계산)'],
  [/중고등학교급식/, 5, '급식(재료량으로 계산)'],
  [/초등학교급식/, 6, '급식(재료량으로 계산)'],
  [/프랜차이즈|업체 제공/, 7, '업체가 낸 값'],
];

async function fetchRaw(dir) {
  const headers = { 'user-agent': 'Mozilla/5.0 (compatible; dataset-download/1.0)', accept: 'application/json', referer: `${BASE}/data/${PK}/standard.do` };
  const getJson = async (url) => {
    const res = await fetch(url, { headers, signal: AbortSignal.timeout(120_000) });
    if (!res.ok) throw new Error(`HTTP ${res.status}: ${url.slice(0, 80)}`);
    return res.json();
  };
  // 포털의 "파일 다운로드" 버튼과 같은 순서: 칸 목록과 전체 건수 → 1만 줄씩
  const header = await getJson(`${BASE}/download/columList.json?pk=${PK}&ext=CSV`);
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, 'columns.json'), JSON.stringify({ fileName: header.fileName, totalCount: header.totalCount, columns: header.columList.map((c) => ({ code: c.columCode, name: c.columNm })) }, null, 1));
  const perPage = 10000;
  const pages = Math.ceil(header.totalCount / perPage);
  for (let page = 1; page <= pages; page++) {
    const q = new URLSearchParams({ publicDataPk: PK });
    for (const c of header.tableVO.colNmList) q.append('colNmList', c);
    q.set('totalCount', String(header.totalCount));
    q.set('svcTableNm', header.tableVO.svcTableNm);
    q.set('perPage', String(perPage));
    q.set('page', String(page));
    const rows = await getJson(`${BASE}/download/standard.json?${q}`);
    fs.writeFileSync(path.join(dir, `page-${String(page).padStart(2, '0')}.json`), JSON.stringify(rows));
    console.log(`${page}/${pages}쪽: ${rows.length}줄`);
    if (page < pages) await new Promise((r) => setTimeout(r, 1500));
  }
  console.log(`전체 ${header.totalCount}건을 ${dir} 에 받았습니다.`);
}

const num = (v) => {
  if (v === null || v === undefined) return null;
  const s = String(v).trim();
  if (s === '' || s === '해당없음' || s === '-') return null;
  const n = Number(s.replace(/,/g, ''));
  return Number.isFinite(n) ? n : null;
};
/** 계산한 값을 100g 에 맞추는 배율. 믿을 수 없으면 null */
const massFactor = (r, carbs, protein, fat) => {
  const water = num(r.WATER);
  if (water === null) return null;
  const sum = water + carbs + protein + fat + (num(r.ASH) ?? 0);
  return sum >= 60 && sum <= 140 ? 100 / sum : null;
};
const r1 = (v) => Math.round((v + Number.EPSILON) * 10) / 10;
const median = (list) => {
  const a = [...list].sort((x, y) => x - y);
  const m = Math.floor(a.length / 2);
  return a.length % 2 ? a[m] : (a[m - 1] + a[m]) / 2;
};
/** "230g", "168.32ml" → 230, 168.3. 기준량과 같은 100 은 1인분 무게가 아니다 → null */
const servingOf = (v) => {
  const m = /^([\d.,]+)\s*(g|ml)$/i.exec(String(v ?? '').trim());
  const n = m ? num(m[1]) : null;
  return n !== null && n > 0 && n !== 100 && n <= 3000 ? r1(n) : null;
};

function build(dir) {
  const rows = fs.readdirSync(dir).filter((f) => /^page-\d+\.json$/.test(f)).sort().flatMap((f) => JSON.parse(fs.readFileSync(path.join(dir, f), 'utf8')));
  if (rows.length === 0) throw new Error(`${dir} 에 원본(page-*.json)이 없습니다. 먼저 fetch 를 실행하세요.`);
  const meta = JSON.parse(fs.readFileSync(path.join(dir, 'columns.json'), 'utf8'));

  const groups = new Map();
  let skipped = 0;
  let unbalanced = 0;
  for (const r of rows) {
    const name = String(r.FOOD_NM ?? '').replace(/\s+/g, ' ').trim();
    const kcal = num(r.ENERC);
    const carbs = num(r.CHOCDF);
    const protein = num(r.PROT);
    const fat = num(r.FATCE);
    const origin = ORIGIN_RANK.find(([re]) => re.test(String(r.FOOD_ORIGIN_NM ?? '')));
    const basis = String(r.NUT_CON_SRTR_QUA ?? '').trim();
    const ok =
      name && origin && /^100\s*(g|ml)$/i.test(basis) && // 100g(ml) 기준인 줄만
      [kcal, carbs, protein, fat].every((v) => v !== null && v >= 0) &&
      carbs + protein + fat <= 105 && kcal <= 950 && (kcal > 0 || carbs + protein + fat < 1);
    if (!ok) {
      skipped += 1;
      continue;
    }
    if (/간편조리/.test(name)) {
      skipped += 1;
      continue;
    }
    const f = /계산/.test(origin[2]) ? massFactor(r, carbs, protein, fat) : 1;
    if (f === null || kcal * f > 950 || (carbs + protein + fat) * f > 105) {
      unbalanced += 1;
      continue;
    }
    const list = groups.get(name) ?? [];
    list.push({ rank: origin[1], origin: origin[2], rep: String(r.FOOD_LV4_NM ?? '').trim(), group: String(r.FOOD_LV3_NM ?? '').trim(), kcal: kcal * f, carbs: carbs * f, protein: protein * f, fat: fat * f, serving: servingOf(r.FOOD_SIZE) });
    groups.set(name, list);
  }

  const foods = [];
  for (const [name, list] of groups) {
    const best = Math.min(...list.map((x) => x.rank));
    const pick = list.filter((x) => x.rank === best);
    const servings = pick.map((x) => x.serving).filter((v) => v !== null);
    foods.push({
      name,
      rep: pick[0].rep && pick[0].rep !== name ? pick[0].rep : null,
      group: pick[0].group,
      origin: pick[0].origin,
      kcal: r1(median(pick.map((x) => x.kcal))),
      carbs: r1(median(pick.map((x) => x.carbs))),
      protein: r1(median(pick.map((x) => x.protein))),
      fat: r1(median(pick.map((x) => x.fat))),
      serving_g: servings.length ? r1(median(servings)) : null,
    });
  }
  foods.sort((a, b) => a.name.localeCompare(b.name, 'ko'));

  const out = {
    source: '전국통합식품영양성분정보(음식)표준데이터 — 식품의약품안전처, 공공데이터포털(data.go.kr) 15100070',
    built_from_rows: meta.totalCount,
    // 줄마다: 이름, 대표 이름(없으면 null), 분류, 자료의 종류, 100g당 kcal·탄수화물·단백질·지방, 1인분 무게(g, 모르면 null)
    columns: ['name', 'rep', 'group', 'origin', 'kcal', 'carbs', 'protein', 'fat', 'serving_g'],
    foods: foods.map((f) => [f.name, f.rep, f.group, f.origin, f.kcal, f.carbs, f.protein, f.fat, f.serving_g]),
  };
  const json = `{\n "source": ${JSON.stringify(out.source)},\n "built_from_rows": ${out.built_from_rows},\n "columns": ${JSON.stringify(out.columns)},\n "foods": [\n${out.foods.map((f) => `  ${JSON.stringify(f)}`).join(',\n')}\n ]\n}\n`;
  fs.mkdirSync(path.dirname(OUT), { recursive: true });
  fs.writeFileSync(OUT, json);
  const byOrigin = {};
  for (const f of foods) byOrigin[f.origin] = (byOrigin[f.origin] ?? 0) + 1;
  console.log(`원본 ${rows.length}줄 → 쓸 수 없는 줄 ${skipped}개와 질량이 맞지 않는 계산값 ${unbalanced}개를 빼고, 음식 ${foods.length}개 (${(Buffer.byteLength(json) / 1024).toFixed(0)}KB)`);
  console.log('자료의 종류별:', JSON.stringify(byOrigin));
  console.log('1인분 무게가 있는 음식:', foods.filter((f) => f.serving_g !== null).length);
}

const [cmd, dir] = process.argv.slice(2);
if (cmd === 'fetch' && dir) await fetchRaw(dir);
else if (cmd === 'build' && dir) build(dir);
else {
  console.error('사용법: node scripts/build-food-db.mjs fetch <폴더>  |  node scripts/build-food-db.mjs build <폴더>');
  process.exitCode = 1;
}
