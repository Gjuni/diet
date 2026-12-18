import fs from 'node:fs';
import { BrandMenus } from '../../src/services/brandMenus.js';
import { buildFoodData } from '../../src/services/foodData.js';
import { FoodDb } from '../../src/services/foodDb.js';
import { toMfdsRow, type MfdsRow } from '../../src/services/mfdsApi.js';

/** 식약처 API 가 실제로 준 줄의 일부: 짬뽕·김밥·탕수육·돼지갈비구이·양갈비, 맥도날드 전부, 메가MGC커피·스타벅스·던킨 몇 개, 원재료 한 줄 */
export const rawRows = (): Array<Record<string, unknown>> => JSON.parse(fs.readFileSync(new URL('../fixtures/mfds-rows.json', import.meta.url), 'utf8')) as Array<Record<string, unknown>>;
export const fixtureRows = (): MfdsRow[] => rawRows().flatMap((r) => toMfdsRow(r) ?? []);

/** 그 줄로 만든 자료 (서버가 받아서 만드는 것과 같은 방법으로) */
export function realDb(): FoodDb {
  const { foods, menus } = buildFoodData(fixtureRows());
  return new FoodDb(foods, new BrandMenus(menus));
}
